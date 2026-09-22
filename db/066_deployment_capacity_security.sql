-- A service's CPU/RAM/disk is an aggregate entitlement.  These columns record
-- the currently applied per-deployment share so reconciliation is observable.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS assigned_cpu NUMERIC(6, 2);
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS assigned_memory_mb INTEGER;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS assigned_disk_gb INTEGER;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS resource_limits_applied_at TIMESTAMPTZ;

-- Provisioning touches Coolify before the final deployment row exists.  A
-- short-lived reservation closes the count-then-create race across API
-- replicas and administrative connector operations.
CREATE TABLE IF NOT EXISTS deployment_capacity_reservations (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id  UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at  TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '20 minutes'),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS deployment_capacity_reservations_service_idx
    ON deployment_capacity_reservations(service_id, expires_at);

CREATE OR REPLACE FUNCTION deployment_capacity_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE owner UUID;
BEGIN
    SELECT user_id INTO owner FROM services WHERE id = NEW.service_id;
    IF owner IS NULL OR owner IS DISTINCT FROM NEW.user_id THEN
        RAISE EXCEPTION 'deployment reservation owner mismatch';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS deployment_capacity_owner_guard_trg ON deployment_capacity_reservations;
CREATE TRIGGER deployment_capacity_owner_guard_trg
    BEFORE INSERT OR UPDATE ON deployment_capacity_reservations
    FOR EACH ROW EXECUTE FUNCTION deployment_capacity_owner_guard();

GRANT SELECT, INSERT, DELETE ON deployment_capacity_reservations TO hosting_app;
ALTER TABLE deployment_capacity_reservations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deployment_capacity_self ON deployment_capacity_reservations;
CREATE POLICY deployment_capacity_self ON deployment_capacity_reservations
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

-- Background reconciliation needs identities only; actual reads/updates still
-- happen through withUser and therefore remain protected by RLS.
CREATE OR REPLACE FUNCTION deployment_resource_reconcile_owners()
RETURNS TABLE(user_id UUID, service_id UUID)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT DISTINCT d.user_id, d.service_id
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE s.status <> 'TERMINATED'
      AND COALESCE(d.coolify_resource_kind, 'APPLICATION') = 'APPLICATION';
$$;
REVOKE ALL ON FUNCTION deployment_resource_reconcile_owners() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_resource_reconcile_owners() TO hosting_app;

-- Trial-abuse signals are one-way HMAC fingerprints; raw IP/User-Agent data
-- is not persisted in the commercial claim ledger.
ALTER TABLE trial_claims ADD COLUMN IF NOT EXISTS network_fingerprint TEXT;
ALTER TABLE trial_claims ADD COLUMN IF NOT EXISTS device_fingerprint TEXT;
CREATE INDEX IF NOT EXISTS trial_claims_network_recent_idx
    ON trial_claims(network_fingerprint, claimed_at DESC)
    WHERE network_fingerprint IS NOT NULL;

CREATE OR REPLACE FUNCTION trial_claim_reserve_risk(
    p_user_id UUID,
    p_email_canonical TEXT,
    p_network_fingerprint TEXT,
    p_device_fingerprint TEXT,
    p_window_days INTEGER DEFAULT 30,
    p_network_limit INTEGER DEFAULT 3
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE recent_count INTEGER;
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'trial claim owner mismatch' USING ERRCODE = '42501';
    END IF;
    IF p_network_fingerprint IS NULL OR char_length(p_network_fingerprint) <> 64 THEN
        RETURN 'RISK_CONTEXT_REQUIRED';
    END IF;

    -- Same network fingerprint is serialized, closing concurrent trial farms.
    PERFORM pg_advisory_xact_lock(hashtext(p_network_fingerprint));

    IF EXISTS (
        SELECT 1 FROM trial_claims
        WHERE user_id = p_user_id OR email_canonical = p_email_canonical
    ) THEN
        RETURN 'ALREADY_USED';
    END IF;

    SELECT count(*)::int INTO recent_count
    FROM trial_claims
    WHERE network_fingerprint = p_network_fingerprint
      AND claimed_at >= NOW() - (GREATEST(1, LEAST(p_window_days, 365)) * INTERVAL '1 day');

    IF recent_count >= GREATEST(1, LEAST(p_network_limit, 20)) THEN
        RETURN 'RISK_LIMIT';
    END IF;

    INSERT INTO trial_claims (
        user_id, email_canonical, network_fingerprint, device_fingerprint
    ) VALUES (
        p_user_id, p_email_canonical, p_network_fingerprint, p_device_fingerprint
    ) ON CONFLICT DO NOTHING;

    RETURN CASE WHEN FOUND THEN 'RESERVED' ELSE 'ALREADY_USED' END;
END;
$$;
REVOKE ALL ON FUNCTION trial_claim_reserve_risk(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trial_claim_reserve_risk(UUID, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO hosting_app;

-- Harden the legacy compatibility helpers too: SECURITY DEFINER must never
-- let the application role probe or reserve another tenant's claim.
CREATE OR REPLACE FUNCTION trial_claim_reserve(p_user_id UUID, p_email_canonical TEXT)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'trial claim owner mismatch' USING ERRCODE = '42501';
    END IF;
    INSERT INTO trial_claims (user_id, email_canonical)
    VALUES (p_user_id, p_email_canonical)
    ON CONFLICT DO NOTHING;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION trial_claim_reserve(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trial_claim_reserve(UUID, TEXT) TO hosting_app;

CREATE OR REPLACE FUNCTION trial_claim_exists_for_user(p_user_id UUID)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'trial claim owner mismatch' USING ERRCODE = '42501';
    END IF;
    RETURN EXISTS (SELECT 1 FROM trial_claims WHERE user_id = p_user_id);
END;
$$;
REVOKE ALL ON FUNCTION trial_claim_exists_for_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trial_claim_exists_for_user(UUID) TO hosting_app;

-- Later complimentary-service migrations replaced invoice_mark_paid and
-- accidentally dropped the trial-to-paid transition introduced in migration
-- 030. A successful invoice payment must always convert the service out of
-- trial mode, while preserving the zero-price grant guard from migration 043.
CREATE OR REPLACE FUNCTION invoice_mark_paid(
    p_invoice_id uuid,
    p_method text DEFAULT 'MANUAL',
    p_provider text DEFAULT NULL,
    p_provider_ref text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    inv RECORD;
    account_role text;
    service_is_grant boolean;
BEGIN
    SELECT * INTO inv FROM invoices WHERE id = p_invoice_id FOR UPDATE;
    IF inv.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı: %', p_invoice_id;
    END IF;

    IF inv.status = 'PAID' THEN
        RETURN false;
    END IF;

    IF inv.total <= 0 THEN
        SELECT lower(u.role) INTO account_role FROM users u WHERE u.id = inv.user_id;
        service_is_grant := false;
        IF inv.service_id IS NOT NULL THEN
            SELECT s.is_complimentary_grant INTO service_is_grant
            FROM services s WHERE s.id = inv.service_id;
        END IF;
        IF account_role IS DISTINCT FROM 'admin' AND NOT COALESCE(service_is_grant, false) THEN
            RAISE EXCEPTION 'FREE_PAYMENT_FORBIDDEN';
        END IF;
    END IF;

    UPDATE invoices
    SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
    WHERE id = p_invoice_id;

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (p_invoice_id, inv.user_id, inv.total, inv.currency, p_method, p_provider, p_provider_ref);

    IF inv.service_id IS NOT NULL THEN
        UPDATE services
        SET status = 'ACTIVE',
            is_trial = false,
            started_at = COALESCE(started_at, NOW()),
            period_ends_at = COALESCE(inv.period_end, period_ends_at),
            updated_at = NOW()
        WHERE id = inv.service_id
          AND status IN ('PENDING', 'PROVISIONING', 'ACTIVE', 'SUSPENDED');
    END IF;

    RETURN true;
END;
$$;

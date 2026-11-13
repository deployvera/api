-- Satın alınan alan adı "hesap alan adım olsun" seçeneğiyle alınabilir (Part B + Part C):
-- kayıt ACTIVE olunca account_domains satırı sahiplik kanıtlı (TXT'siz) oluşur ve joker CNAME
-- registrar üzerinden yazılır. Proje bağlamayla (deployment_id) birbirini dışlar.
-- Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part B/C.

ALTER TABLE domain_registrations
    ADD COLUMN IF NOT EXISTS as_account_domain boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS make_default boolean NOT NULL DEFAULT false;

ALTER TABLE domain_registrations
    DROP CONSTRAINT IF EXISTS domain_registrations_account_xor_project;
ALTER TABLE domain_registrations
    ADD CONSTRAINT domain_registrations_account_xor_project
    CHECK (NOT as_account_domain OR deployment_id IS NULL);

CREATE INDEX IF NOT EXISTS domain_registrations_account_bind_idx
    ON domain_registrations (bind_next_at)
    WHERE status = 'ACTIVE' AND as_account_domain AND bound_at IS NULL;

-- Sipariş oluşturulduktan sonra aynı işlemde çağrılır (withUser). Yalnız kendi,
-- ödenmemiş ve projesiz siparişi işaretleyebilir.
CREATE OR REPLACE FUNCTION domain_registration_set_account_intent(
    p_id uuid, p_make_default boolean
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE changed uuid;
BEGIN
    UPDATE domain_registrations
    SET as_account_domain = true, make_default = COALESCE(p_make_default, false), updated_at = now()
    WHERE id = p_id AND user_id = app_current_user_id()
      AND status = 'PENDING_PAYMENT' AND deployment_id IS NULL
    RETURNING id INTO changed;
    RETURN changed IS NOT NULL;
END;
$$;

-- ACTIVE olunca hesap alan adı kurulumu da sıraya girer.
CREATE OR REPLACE FUNCTION domain_registration_complete(
    p_id uuid, p_registrar text, p_ref text, p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE changed uuid;
BEGIN
    UPDATE domain_registrations
    SET status = 'ACTIVE', registrar = p_registrar, registrar_ref = p_ref,
        expires_at = p_expires_at, failure_code = NULL, next_attempt_at = NULL,
        bind_next_at = CASE WHEN deployment_id IS NOT NULL OR as_account_domain THEN now() END,
        updated_at = now()
    WHERE id = p_id AND status = 'REGISTERING'
    RETURNING id INTO changed;
    RETURN changed IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION domain_registration_account_claim(
    p_limit integer DEFAULT 10,
    p_max_attempts integer DEFAULT 12,
    p_lease_seconds integer DEFAULT 600
)
RETURNS TABLE (
    reg_id uuid, reg_user_id uuid, reg_domain text,
    reg_make_default boolean, reg_bind_attempts integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    WITH due AS (
        SELECT r.id FROM domain_registrations r
        WHERE r.status = 'ACTIVE' AND r.as_account_domain AND r.bound_at IS NULL
          AND r.bind_attempts < p_max_attempts AND r.bind_next_at <= now()
        ORDER BY r.bind_next_at
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE domain_registrations r
    SET bind_attempts = r.bind_attempts + 1,
        bind_next_at = now() + make_interval(secs => p_lease_seconds),
        updated_at = now()
    FROM due
    WHERE r.id = due.id
    RETURNING r.id, r.user_id, r.domain, r.make_default, r.bind_attempts;
END;
$$;

REVOKE ALL ON FUNCTION domain_registration_set_account_intent(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_registration_set_account_intent(uuid, boolean) TO hosting_app;
REVOKE ALL ON FUNCTION domain_registration_account_claim(integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION domain_registration_account_claim(integer, integer, integer) TO hosting_app;

-- 155 — Paddle Billing entegrasyonu (müşteriler, abonelikler, idempotent webhook, plan/hizmet bağlantısı).
--
-- Geri almak: ilgili tablolar/sütunlar kaldırılabilir; geçmiş fatura/ödeme kayıtları korunur.

ALTER TABLE plans ADD COLUMN IF NOT EXISTS paddle_product_id TEXT;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS paddle_monthly_price_id TEXT;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS paddle_yearly_price_id TEXT;

UPDATE plans AS p
SET paddle_product_id = COALESCE(p.paddle_product_id, v.product_id),
    paddle_monthly_price_id = COALESCE(p.paddle_monthly_price_id, v.monthly_price_id),
    updated_at = NOW()
FROM (VALUES
    ('container-basic',    'pro_01m7wad8cg58kfy12174ws8tyt', 'pri_01m7wajjkwkhe4821mvenn0zp6'),
    ('container-standard', 'pro_01m7wadm6me5dfmdj90dew3386', 'pri_01m7wak63v7z9v0wh4sfny8etx'),
    ('container-pro',      'pro_01m7wae97m9gcj9xp4ynbzjmv8', 'pri_01m7wakrr148n6cdx1jsab83jn')
) AS v(id, product_id, monthly_price_id)
WHERE p.id = v.id;

ALTER TABLE services ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT 'MANUAL';
ALTER TABLE services ADD COLUMN IF NOT EXISTS paddle_subscription_id TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_payment_provider_check') THEN
        ALTER TABLE services ADD CONSTRAINT services_payment_provider_check
            CHECK (payment_provider IN ('MANUAL', 'IYZICO', 'PADDLE'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS services_paddle_subscription_unique
    ON services (paddle_subscription_id) WHERE paddle_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS payments_paddle_ref_unique
    ON payments (provider, provider_ref) WHERE provider = 'paddle' AND provider_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS paddle_customers (
    customer_id TEXT PRIMARY KEY,
    user_id     UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    email       TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT ON paddle_customers TO hosting_app;
ALTER TABLE paddle_customers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS paddle_customers_self ON paddle_customers;
CREATE POLICY paddle_customers_self ON paddle_customers
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

CREATE TABLE IF NOT EXISTS paddle_subscriptions (
    subscription_id          TEXT PRIMARY KEY,
    customer_id              TEXT NOT NULL REFERENCES paddle_customers(customer_id) ON DELETE RESTRICT,
    user_id                  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service_id               UUID UNIQUE REFERENCES services(id) ON DELETE SET NULL,
    plan_id                  TEXT REFERENCES plans(id),
    status                   TEXT NOT NULL,
    price_id                 TEXT NOT NULL,
    product_id               TEXT NOT NULL,
    billing_cycle            TEXT CHECK (billing_cycle IN ('MONTHLY', 'YEARLY')),
    currency_code            CHAR(3),
    scheduled_change_action  TEXT,
    scheduled_change_at      TIMESTAMPTZ,
    current_period_starts_at TIMESTAMPTZ,
    current_period_ends_at   TIMESTAMPTZ,
    last_event_id            TEXT,
    last_event_occurred_at   TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS paddle_subscriptions_user_idx ON paddle_subscriptions (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS paddle_subscriptions_customer_idx ON paddle_subscriptions (customer_id);

GRANT SELECT ON paddle_subscriptions TO hosting_app;
ALTER TABLE paddle_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS paddle_subscriptions_self ON paddle_subscriptions;
CREATE POLICY paddle_subscriptions_self ON paddle_subscriptions
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

CREATE TABLE IF NOT EXISTS paddle_webhook_events (
    event_id     TEXT PRIMARY KEY,
    event_type   TEXT NOT NULL,
    occurred_at  TIMESTAMPTZ NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON paddle_webhook_events FROM PUBLIC, hosting_app;

-- Paddle abonelikleri yenileme ve gecikme yönetimini kendisi yapar; yerel cron çift fatura kesmez.
DROP FUNCTION IF EXISTS billing_services_due(integer);
CREATE FUNCTION billing_services_due(p_lead_days integer DEFAULT 3)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, plan_id text, label text,
    billing_cycle text, unit_price numeric, currency text, period_ends_at timestamptz,
    is_trial boolean
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT s.id, s.user_id, u.email::text, s.plan_id::text, s.label::text,
           s.billing_cycle::text, s.unit_price, s.currency::text, s.period_ends_at,
           s.is_trial
    FROM services s
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.payment_provider <> 'PADDLE'
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + (GREATEST(p_lead_days, 0) || ' days')::interval
      AND NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.service_id = s.id AND i.period_start = s.period_ends_at
      );
$$;

CREATE OR REPLACE FUNCTION billing_services_to_suspend(p_grace_days integer DEFAULT 7)
RETURNS TABLE (id uuid, user_id uuid, user_email text, invoice_id uuid, invoice_number text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT DISTINCT ON (s.id) s.id, s.user_id, u.email::text, i.id, i.number::text
    FROM services s
    JOIN invoices i ON i.service_id = s.id
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.payment_provider <> 'PADDLE'
      AND s.is_trial IS NOT TRUE
      AND i.status = 'UNPAID'
      AND i.billing_kind = 'RENEWAL'
      AND i.total > 0
      AND i.due_at <= NOW()
    ORDER BY s.id, i.due_at;
$$;

CREATE OR REPLACE FUNCTION admin_set_plan_paddle(
    p_admin_id uuid,
    p_plan_id text,
    p_product_id text,
    p_monthly_price_id text,
    p_yearly_price_id text
)
RETURNS SETOF plans
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    UPDATE plans
    SET paddle_product_id = NULLIF(trim(COALESCE(p_product_id, '')), ''),
        paddle_monthly_price_id = NULLIF(trim(COALESCE(p_monthly_price_id, '')), ''),
        paddle_yearly_price_id = NULLIF(trim(COALESCE(p_yearly_price_id, '')), ''),
        updated_at = NOW()
    WHERE id = p_plan_id
    RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION paddle_claim_webhook_event(
    p_event_id text,
    p_event_type text,
    p_occurred_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    claimed boolean;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    INSERT INTO paddle_webhook_events (event_id, event_type, occurred_at)
    VALUES (p_event_id, p_event_type, COALESCE(p_occurred_at, NOW()))
    ON CONFLICT (event_id) DO NOTHING
    RETURNING true INTO claimed;
    RETURN COALESCE(claimed, false);
END;
$$;

CREATE OR REPLACE FUNCTION paddle_release_webhook_event(p_event_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    DELETE FROM paddle_webhook_events WHERE event_id = p_event_id;
END;
$$;

CREATE OR REPLACE FUNCTION paddle_resolve_user_by_email(p_email text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
DECLARE
    found_id uuid;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    IF p_email IS NULL OR trim(p_email) = '' THEN RETURN NULL; END IF;
    SELECT id INTO found_id FROM users WHERE lower(email) = lower(trim(p_email)) LIMIT 1;
    RETURN found_id;
END;
$$;

CREATE OR REPLACE FUNCTION paddle_resolve_plan_by_ids(
    p_plan_id text,
    p_price_id text,
    p_product_id text
)
RETURNS text
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT id FROM plans
    WHERE (p_plan_id IS NOT NULL AND id = p_plan_id)
       OR (p_price_id IS NOT NULL AND (paddle_monthly_price_id = p_price_id OR paddle_yearly_price_id = p_price_id))
       OR (p_product_id IS NOT NULL AND paddle_product_id = p_product_id)
    ORDER BY
        CASE WHEN p_plan_id IS NOT NULL AND id = p_plan_id THEN 0
             WHEN p_price_id IS NOT NULL AND (paddle_monthly_price_id = p_price_id OR paddle_yearly_price_id = p_price_id) THEN 1
             ELSE 2 END
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION paddle_upsert_customer(
    p_customer_id text,
    p_user_id uuid,
    p_email text
)
RETURNS SETOF paddle_customers
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    IF p_customer_id IS NULL OR trim(p_customer_id) = '' OR p_user_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_PADDLE_CUSTOMER';
    END IF;
    RETURN QUERY
    INSERT INTO paddle_customers (customer_id, user_id, email)
    VALUES (trim(p_customer_id), p_user_id, lower(trim(COALESCE(p_email, ''))))
    ON CONFLICT (user_id) DO UPDATE
        SET customer_id = EXCLUDED.customer_id,
            email = CASE WHEN EXCLUDED.email <> '' THEN EXCLUDED.email ELSE paddle_customers.email END,
            updated_at = NOW()
    RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION paddle_upsert_subscription(
    p_subscription_id text,
    p_customer_id text,
    p_user_id uuid,
    p_status text,
    p_price_id text,
    p_product_id text,
    p_plan_id text,
    p_billing_cycle text,
    p_currency_code text,
    p_scheduled_change_action text,
    p_scheduled_change_at timestamptz,
    p_period_starts_at timestamptz,
    p_period_ends_at timestamptz,
    p_event_id text,
    p_occurred_at timestamptz,
    p_service_label text DEFAULT NULL,
    p_revoke_on_past_due boolean DEFAULT false
)
RETURNS TABLE (
    subscription_id text,
    service_id uuid,
    user_id uuid,
    status text,
    plan_id text,
    stale boolean,
    should_stop_resources boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    existing paddle_subscriptions;
    resolved_user_id uuid;
    resolved_plan_id text;
    plan_row plans;
    svc_id uuid;
    svc_status text;
    normalized_status text := lower(trim(COALESCE(p_status, '')));
    cycle text := CASE WHEN upper(COALESCE(p_billing_cycle, '')) = 'YEARLY' THEN 'YEARLY' ELSE 'MONTHLY' END;
    currency text := upper(COALESCE(NULLIF(trim(p_currency_code), ''), 'USD'));
    grant_access boolean := normalized_status IN ('active', 'trialing');
    revoke_access boolean := normalized_status IN ('canceled', 'paused') OR (p_revoke_on_past_due AND normalized_status = 'past_due');
    stop_flag boolean := false;
    effective_unit_price numeric(10, 2);
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;

    SELECT * INTO existing FROM paddle_subscriptions ps
    WHERE ps.subscription_id = p_subscription_id FOR UPDATE;

    IF existing.subscription_id IS NOT NULL
       AND existing.last_event_occurred_at IS NOT NULL
       AND p_occurred_at IS NOT NULL
       AND p_occurred_at < existing.last_event_occurred_at THEN
        RETURN QUERY SELECT existing.subscription_id, existing.service_id, existing.user_id,
            existing.status, existing.plan_id, true, false;
        RETURN;
    END IF;

    resolved_user_id := COALESCE(
        p_user_id,
        existing.user_id,
        (SELECT pc.user_id FROM paddle_customers pc WHERE pc.customer_id = p_customer_id LIMIT 1)
    );
    IF resolved_user_id IS NULL THEN
        RAISE EXCEPTION 'PADDLE_USER_NOT_FOUND';
    END IF;

    PERFORM 1 FROM paddle_customers pc WHERE pc.customer_id = p_customer_id;
    IF NOT FOUND THEN
        PERFORM paddle_upsert_customer(
            p_customer_id,
            resolved_user_id,
            COALESCE((SELECT u.email FROM users u WHERE u.id = resolved_user_id), '')
        );
    END IF;

    resolved_plan_id := COALESCE(
        paddle_resolve_plan_by_ids(p_plan_id, p_price_id, p_product_id),
        existing.plan_id
    );
    IF resolved_plan_id IS NOT NULL THEN
        SELECT * INTO plan_row FROM plans WHERE id = resolved_plan_id;
    END IF;

    svc_id := COALESCE(
        existing.service_id,
        (SELECT s.id FROM services s WHERE s.paddle_subscription_id = p_subscription_id LIMIT 1)
    );

    IF svc_id IS NULL AND plan_row.id IS NOT NULL AND grant_access THEN
        effective_unit_price := CASE
            WHEN currency = 'EUR' THEN COALESCE(CASE WHEN cycle = 'YEARLY' THEN plan_row.yearly_price_eur * 12 ELSE plan_row.monthly_price_eur END, 0)
            WHEN currency = 'TRY' THEN CASE WHEN cycle = 'YEARLY' THEN plan_row.yearly_price * 12 ELSE plan_row.monthly_price END
            ELSE COALESCE(CASE WHEN cycle = 'YEARLY' THEN plan_row.yearly_price_usd * 12 ELSE plan_row.monthly_price_usd END, 0)
        END;
        INSERT INTO services (
            user_id, plan_id, label, status, billing_cycle, unit_price, currency,
            cpu_limit, memory_mb, disk_gb, app_quota, is_trial, started_at,
            period_ends_at, payment_provider, paddle_subscription_id
        ) VALUES (
            resolved_user_id, plan_row.id, NULLIF(trim(COALESCE(p_service_label, '')), ''),
            'ACTIVE', cycle, effective_unit_price, currency,
            plan_row.cpu_limit, plan_row.memory_mb, plan_row.disk_gb, plan_row.app_quota,
            (normalized_status = 'trialing'), NOW(), p_period_ends_at, 'PADDLE', p_subscription_id
        )
        RETURNING services.id INTO svc_id;
    ELSIF svc_id IS NOT NULL THEN
        SELECT s.status INTO svc_status FROM services s WHERE s.id = svc_id FOR UPDATE;
        IF grant_access AND svc_status IS DISTINCT FROM 'TERMINATED' THEN
            UPDATE services s
            SET status = 'ACTIVE',
                payment_provider = 'PADDLE',
                paddle_subscription_id = p_subscription_id,
                is_trial = (normalized_status = 'trialing'),
                started_at = COALESCE(s.started_at, NOW()),
                period_ends_at = COALESCE(GREATEST(s.period_ends_at, p_period_ends_at), p_period_ends_at, s.period_ends_at),
                plan_id = COALESCE(plan_row.id, s.plan_id),
                cpu_limit = COALESCE(plan_row.cpu_limit, s.cpu_limit),
                memory_mb = COALESCE(plan_row.memory_mb, s.memory_mb),
                disk_gb = COALESCE(plan_row.disk_gb, s.disk_gb),
                app_quota = COALESCE(plan_row.app_quota, s.app_quota),
                billing_cycle = COALESCE(cycle, s.billing_cycle),
                updated_at = NOW()
            WHERE s.id = svc_id;
        ELSIF revoke_access AND svc_status IN ('ACTIVE', 'PENDING', 'PROVISIONING') THEN
            UPDATE services s
            SET status = 'SUSPENDED',
                is_trial = false,
                cancelled_at = CASE WHEN normalized_status = 'canceled' THEN COALESCE(s.cancelled_at, NOW()) ELSE s.cancelled_at END,
                updated_at = NOW()
            WHERE s.id = svc_id;
            stop_flag := true;
        END IF;
    END IF;

    INSERT INTO paddle_subscriptions (
        subscription_id, customer_id, user_id, service_id, plan_id, status,
        price_id, product_id, billing_cycle, currency_code,
        scheduled_change_action, scheduled_change_at,
        current_period_starts_at, current_period_ends_at,
        last_event_id, last_event_occurred_at
    ) VALUES (
        p_subscription_id, p_customer_id, resolved_user_id, svc_id, resolved_plan_id, normalized_status,
        COALESCE(p_price_id, ''), COALESCE(p_product_id, ''), cycle, currency,
        NULLIF(trim(COALESCE(p_scheduled_change_action, '')), ''), p_scheduled_change_at,
        p_period_starts_at, p_period_ends_at, p_event_id, p_occurred_at
    )
    ON CONFLICT ON CONSTRAINT paddle_subscriptions_pkey DO UPDATE
        SET customer_id = EXCLUDED.customer_id,
            service_id = COALESCE(EXCLUDED.service_id, paddle_subscriptions.service_id),
            plan_id = COALESCE(EXCLUDED.plan_id, paddle_subscriptions.plan_id),
            status = EXCLUDED.status,
            price_id = CASE WHEN EXCLUDED.price_id <> '' THEN EXCLUDED.price_id ELSE paddle_subscriptions.price_id END,
            product_id = CASE WHEN EXCLUDED.product_id <> '' THEN EXCLUDED.product_id ELSE paddle_subscriptions.product_id END,
            billing_cycle = COALESCE(EXCLUDED.billing_cycle, paddle_subscriptions.billing_cycle),
            currency_code = COALESCE(EXCLUDED.currency_code, paddle_subscriptions.currency_code),
            scheduled_change_action = EXCLUDED.scheduled_change_action,
            scheduled_change_at = EXCLUDED.scheduled_change_at,
            current_period_starts_at = COALESCE(EXCLUDED.current_period_starts_at, paddle_subscriptions.current_period_starts_at),
            current_period_ends_at = COALESCE(EXCLUDED.current_period_ends_at, paddle_subscriptions.current_period_ends_at),
            last_event_id = EXCLUDED.last_event_id,
            last_event_occurred_at = EXCLUDED.last_event_occurred_at,
            updated_at = NOW();

    RETURN QUERY SELECT p_subscription_id, svc_id, resolved_user_id, normalized_status, resolved_plan_id, false, stop_flag;
END;
$$;

CREATE OR REPLACE FUNCTION paddle_record_transaction_completed(
    p_transaction_id text,
    p_customer_id text,
    p_user_id uuid,
    p_subscription_id text,
    p_invoice_id uuid,
    p_plan_id text,
    p_price_id text,
    p_product_id text,
    p_billing_cycle text,
    p_currency_code text,
    p_subtotal numeric,
    p_tax numeric,
    p_total numeric,
    p_period_starts_at timestamptz,
    p_period_ends_at timestamptz,
    p_service_label text DEFAULT NULL
)
RETURNS TABLE (invoice_id uuid, service_id uuid, user_id uuid, newly_paid boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    existing_pay RECORD;
    resolved_user_id uuid;
    resolved_plan_id text;
    plan_row plans;
    svc_id uuid;
    inv invoices;
    inv_number text;
    cycle text := CASE WHEN upper(COALESCE(p_billing_cycle, '')) = 'YEARLY' THEN 'YEARLY' ELSE 'MONTHLY' END;
    currency text := upper(COALESCE(NULLIF(trim(p_currency_code), ''), 'USD'));
    existing_started timestamptz;
    desc_text text;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;

    SELECT p.invoice_id, i.service_id, i.user_id INTO existing_pay
    FROM payments p
    JOIN invoices i ON i.id = p.invoice_id
    WHERE p.provider = 'paddle' AND p.provider_ref = p_transaction_id
    LIMIT 1;

    IF existing_pay.invoice_id IS NOT NULL THEN
        RETURN QUERY SELECT existing_pay.invoice_id, existing_pay.service_id, existing_pay.user_id, false;
        RETURN;
    END IF;

    resolved_user_id := COALESCE(
        p_user_id,
        (SELECT pc.user_id FROM paddle_customers pc WHERE pc.customer_id = p_customer_id LIMIT 1),
        (SELECT ps.user_id FROM paddle_subscriptions ps WHERE ps.subscription_id = p_subscription_id LIMIT 1)
    );
    IF resolved_user_id IS NULL THEN
        RAISE EXCEPTION 'PADDLE_USER_NOT_FOUND';
    END IF;

    IF p_customer_id IS NOT NULL AND trim(p_customer_id) <> '' THEN
        PERFORM 1 FROM paddle_customers pc WHERE pc.customer_id = p_customer_id;
        IF NOT FOUND THEN
            PERFORM paddle_upsert_customer(
                p_customer_id,
                resolved_user_id,
                COALESCE((SELECT u.email FROM users u WHERE u.id = resolved_user_id), '')
            );
        END IF;
    END IF;

    IF p_invoice_id IS NOT NULL THEN
        SELECT * INTO inv FROM invoices i WHERE i.id = p_invoice_id AND i.user_id = resolved_user_id FOR UPDATE;
        IF inv.id IS NULL THEN
            RAISE EXCEPTION 'INVOICE_NOT_FOUND';
        END IF;
        IF inv.service_id IS NOT NULL THEN
            UPDATE services s
            SET payment_provider = 'PADDLE',
                paddle_subscription_id = COALESCE(p_subscription_id, s.paddle_subscription_id),
                updated_at = NOW()
            WHERE s.id = inv.service_id;
        END IF;
        IF invoice_mark_paid(inv.id, 'CARD', 'paddle', p_transaction_id) THEN
            RETURN QUERY SELECT inv.id, inv.service_id, inv.user_id, true;
        ELSE
            RETURN QUERY SELECT inv.id, inv.service_id, inv.user_id, false;
        END IF;
        RETURN;
    END IF;

    resolved_plan_id := paddle_resolve_plan_by_ids(p_plan_id, p_price_id, p_product_id);
    IF resolved_plan_id IS NOT NULL THEN
        SELECT * INTO plan_row FROM plans WHERE id = resolved_plan_id;
    END IF;

    IF p_subscription_id IS NOT NULL THEN
        SELECT COALESCE(
            (SELECT ps.service_id FROM paddle_subscriptions ps WHERE ps.subscription_id = p_subscription_id LIMIT 1),
            (SELECT s.id FROM services s WHERE s.paddle_subscription_id = p_subscription_id LIMIT 1)
        ) INTO svc_id;
    END IF;

    IF svc_id IS NULL AND plan_row.id IS NOT NULL THEN
        INSERT INTO services (
            user_id, plan_id, label, status, billing_cycle, unit_price, currency,
            cpu_limit, memory_mb, disk_gb, app_quota, is_trial, started_at,
            period_ends_at, payment_provider, paddle_subscription_id
        ) VALUES (
            resolved_user_id, plan_row.id, NULLIF(trim(COALESCE(p_service_label, '')), ''),
            'ACTIVE', cycle, COALESCE(p_subtotal, p_total, 0), currency,
            plan_row.cpu_limit, plan_row.memory_mb, plan_row.disk_gb, plan_row.app_quota,
            false, NOW(), p_period_ends_at, 'PADDLE', p_subscription_id
        )
        RETURNING id INTO svc_id;
    END IF;

    IF svc_id IS NOT NULL THEN
        SELECT s.started_at INTO existing_started FROM services s WHERE s.id = svc_id;
    END IF;

    inv_number := next_invoice_number();
    desc_text := COALESCE(plan_row.name->>'tr', resolved_plan_id, 'DeployVera Subscription')
        || ' — Paddle (' || lower(cycle) || ')';

    INSERT INTO invoices (
        user_id, service_id, number, status, currency,
        subtotal, tax_rate, tax_amount, total,
        period_start, period_end, due_at, billing_kind, paid_at
    ) VALUES (
        resolved_user_id, svc_id, inv_number, 'PAID', currency,
        COALESCE(p_subtotal, p_total, 0),
        CASE WHEN COALESCE(p_subtotal, 0) > 0 AND COALESCE(p_tax, 0) > 0
             THEN round((p_tax / p_subtotal) * 100, 2) ELSE 0 END,
        COALESCE(p_tax, 0),
        COALESCE(p_total, p_subtotal, 0),
        p_period_starts_at,
        p_period_ends_at,
        NOW() + interval '24 hours',
        CASE WHEN existing_started IS NOT NULL THEN 'RENEWAL' ELSE 'INITIAL' END,
        NOW()
    )
    RETURNING * INTO inv;

    INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
    VALUES (inv.id, desc_text, 1, inv.subtotal, inv.subtotal);

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (inv.id, inv.user_id, inv.total, inv.currency, 'CARD', 'paddle', p_transaction_id);

    IF svc_id IS NOT NULL THEN
        UPDATE services s
        SET status = CASE WHEN s.status = 'TERMINATED' THEN 'TERMINATED' ELSE 'ACTIVE' END,
            payment_provider = 'PADDLE',
            paddle_subscription_id = COALESCE(p_subscription_id, s.paddle_subscription_id),
            is_trial = false,
            started_at = COALESCE(s.started_at, NOW()),
            period_ends_at = COALESCE(GREATEST(s.period_ends_at, p_period_ends_at), p_period_ends_at, s.period_ends_at),
            updated_at = NOW()
        WHERE s.id = svc_id;
    END IF;

    IF p_subscription_id IS NOT NULL AND svc_id IS NOT NULL THEN
        UPDATE paddle_subscriptions
        SET service_id = COALESCE(paddle_subscriptions.service_id, svc_id),
            updated_at = NOW()
        WHERE subscription_id = p_subscription_id;
    END IF;

    RETURN QUERY SELECT inv.id, svc_id, resolved_user_id, true;
END;
$$;

REVOKE ALL ON FUNCTION billing_services_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_services_to_suspend(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_set_plan_paddle(uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_claim_webhook_event(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_release_webhook_event(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_resolve_user_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_resolve_plan_by_ids(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_upsert_customer(text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_upsert_subscription(text, text, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION paddle_record_transaction_completed(text, text, uuid, text, uuid, text, text, text, text, text, numeric, numeric, numeric, timestamptz, timestamptz, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION billing_services_due(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_services_to_suspend(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_set_plan_paddle(uuid, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_claim_webhook_event(text, text, timestamptz) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_release_webhook_event(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_resolve_user_by_email(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_resolve_plan_by_ids(text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_upsert_customer(text, uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_upsert_subscription(text, text, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean) TO hosting_app;
GRANT EXECUTE ON FUNCTION paddle_record_transaction_completed(text, text, uuid, text, uuid, text, text, text, text, text, numeric, numeric, numeric, timestamptz, timestamptz, text) TO hosting_app;

-- 160 — Paddle Sandbox ödeme, fatura ve hizmet kayıtlarını canlı gelirden ve operasyon sayaçlarından ayırır.

ALTER TABLE services ADD COLUMN IF NOT EXISTS is_sandbox boolean NOT NULL DEFAULT false;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_sandbox boolean NOT NULL DEFAULT false;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_sandbox boolean NOT NULL DEFAULT false;
ALTER TABLE paddle_subscriptions ADD COLUMN IF NOT EXISTS is_sandbox boolean NOT NULL DEFAULT false;

UPDATE payments p
SET is_sandbox = true
FROM invoices i
WHERE p.invoice_id = i.id
  AND i.is_sandbox = true
  AND p.is_sandbox = false;

UPDATE services s
SET is_sandbox = true,
    updated_at = NOW()
FROM invoices i
WHERE i.service_id = s.id
  AND i.is_sandbox = true
  AND s.is_sandbox = false;

UPDATE paddle_subscriptions ps
SET is_sandbox = true,
    updated_at = NOW()
FROM services s
WHERE ps.service_id = s.id
  AND s.is_sandbox = true
  AND ps.is_sandbox = false;

DROP FUNCTION IF EXISTS paddle_upsert_subscription(
    text, text, uuid, text, text, text, text, text, text, text,
    timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean, uuid
);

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
    p_revoke_on_past_due boolean DEFAULT true,
    p_invoice_id uuid DEFAULT NULL,
    p_is_sandbox boolean DEFAULT false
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

    IF NULLIF(trim(COALESCE(p_subscription_id, '')), '') IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('deployvera:paddle-sub:' || trim(p_subscription_id), 0));
    END IF;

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
        CASE WHEN p_invoice_id IS NOT NULL THEN
            (SELECT i.service_id FROM invoices i WHERE i.id = p_invoice_id AND i.user_id = resolved_user_id LIMIT 1)
        END,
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
            period_ends_at, payment_provider, paddle_subscription_id, is_sandbox
        ) VALUES (
            resolved_user_id, plan_row.id, NULLIF(trim(COALESCE(p_service_label, '')), ''),
            'ACTIVE', cycle, effective_unit_price, currency,
            plan_row.cpu_limit, plan_row.memory_mb, plan_row.disk_gb, plan_row.app_quota,
            (normalized_status = 'trialing'), NOW(), p_period_ends_at, 'PADDLE', p_subscription_id, p_is_sandbox
        )
        RETURNING services.id INTO svc_id;
    ELSIF svc_id IS NOT NULL THEN
        SELECT s.status INTO svc_status FROM services s WHERE s.id = svc_id FOR UPDATE;
        IF grant_access AND svc_status IS DISTINCT FROM 'TERMINATED' THEN
            IF NULLIF(trim(COALESCE(p_subscription_id, '')), '') IS NOT NULL THEN
                UPDATE services s2
                SET paddle_subscription_id = NULL,
                    updated_at = NOW()
                WHERE s2.paddle_subscription_id = p_subscription_id
                  AND s2.id <> svc_id;
            END IF;

            UPDATE services s
            SET status = 'ACTIVE',
                payment_provider = 'PADDLE',
                paddle_subscription_id = p_subscription_id,
                is_sandbox = (s.is_sandbox OR p_is_sandbox),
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
                is_sandbox = (s.is_sandbox OR p_is_sandbox),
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
        last_event_id, last_event_occurred_at, is_sandbox
    ) VALUES (
        p_subscription_id, p_customer_id, resolved_user_id, svc_id, resolved_plan_id, normalized_status,
        COALESCE(p_price_id, ''), COALESCE(p_product_id, ''), cycle, currency,
        NULLIF(trim(COALESCE(p_scheduled_change_action, '')), ''), p_scheduled_change_at,
        p_period_starts_at, p_period_ends_at, p_event_id, p_occurred_at, p_is_sandbox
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
            is_sandbox = (paddle_subscriptions.is_sandbox OR EXCLUDED.is_sandbox),
            updated_at = NOW();

    RETURN QUERY SELECT p_subscription_id, svc_id, resolved_user_id, normalized_status, resolved_plan_id, false, stop_flag;
END;
$$;

DROP FUNCTION IF EXISTS paddle_record_transaction_completed(
    text, text, uuid, text, uuid, text, text, text, text, text,
    numeric, numeric, numeric, timestamptz, timestamptz, text
);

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
    p_service_label text DEFAULT NULL,
    p_is_sandbox boolean DEFAULT false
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

    IF NULLIF(trim(COALESCE(p_subscription_id, '')), '') IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('deployvera:paddle-sub:' || trim(p_subscription_id), 0));
    END IF;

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
            IF p_subscription_id IS NOT NULL THEN
                UPDATE services s2
                SET paddle_subscription_id = NULL,
                    status = CASE
                        WHEN s2.status = 'ACTIVE'
                             AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.service_id = s2.id)
                             AND NOT EXISTS (SELECT 1 FROM invoices i2 WHERE i2.service_id = s2.id AND i2.status = 'PAID')
                        THEN 'CANCELLED'
                        ELSE s2.status
                    END,
                    updated_at = NOW()
                WHERE s2.paddle_subscription_id = p_subscription_id
                  AND s2.id <> inv.service_id;

                UPDATE paddle_subscriptions
                SET service_id = inv.service_id,
                    is_sandbox = (paddle_subscriptions.is_sandbox OR p_is_sandbox),
                    updated_at = NOW()
                WHERE subscription_id = p_subscription_id;
            END IF;

            UPDATE services s
            SET payment_provider = 'PADDLE',
                paddle_subscription_id = COALESCE(p_subscription_id, s.paddle_subscription_id),
                is_sandbox = (s.is_sandbox OR p_is_sandbox),
                updated_at = NOW()
            WHERE s.id = inv.service_id;
        END IF;
        IF invoice_mark_paid(inv.id, 'CARD', 'paddle', p_transaction_id) THEN
            IF p_is_sandbox THEN
                UPDATE invoices SET is_sandbox = true, updated_at = NOW() WHERE id = inv.id;
                UPDATE payments p SET is_sandbox = true WHERE p.invoice_id = inv.id AND p.provider = 'paddle' AND p.provider_ref = p_transaction_id;
            END IF;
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
            (SELECT s.id FROM services s WHERE s.paddle_subscription_id = p_subscription_id LIMIT 1),
            (SELECT ps.service_id FROM paddle_subscriptions ps WHERE ps.subscription_id = p_subscription_id LIMIT 1)
        ) INTO svc_id;
    END IF;

    IF svc_id IS NULL AND plan_row.id IS NOT NULL THEN
        INSERT INTO services (
            user_id, plan_id, label, status, billing_cycle, unit_price, currency,
            cpu_limit, memory_mb, disk_gb, app_quota, is_trial, started_at,
            period_ends_at, payment_provider, paddle_subscription_id, is_sandbox
        ) VALUES (
            resolved_user_id, plan_row.id, NULLIF(trim(COALESCE(p_service_label, '')), ''),
            'ACTIVE', cycle, COALESCE(p_subtotal, p_total, 0), currency,
            plan_row.cpu_limit, plan_row.memory_mb, plan_row.disk_gb, plan_row.app_quota,
            false, NOW(), p_period_ends_at, 'PADDLE', p_subscription_id, p_is_sandbox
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
        period_start, period_end, due_at, billing_kind, paid_at, is_sandbox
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
        NOW(),
        p_is_sandbox
    )
    RETURNING * INTO inv;

    INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
    VALUES (inv.id, desc_text, 1, inv.subtotal, inv.subtotal);

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref, is_sandbox)
    VALUES (inv.id, inv.user_id, inv.total, inv.currency, 'CARD', 'paddle', p_transaction_id, p_is_sandbox);

    IF svc_id IS NOT NULL THEN
        UPDATE services s
        SET status = CASE WHEN s.status = 'TERMINATED' THEN 'TERMINATED' ELSE 'ACTIVE' END,
            payment_provider = 'PADDLE',
            paddle_subscription_id = COALESCE(p_subscription_id, s.paddle_subscription_id),
            is_sandbox = (s.is_sandbox OR p_is_sandbox),
            is_trial = false,
            started_at = COALESCE(s.started_at, NOW()),
            period_ends_at = COALESCE(GREATEST(s.period_ends_at, p_period_ends_at), p_period_ends_at, s.period_ends_at),
            updated_at = NOW()
        WHERE s.id = svc_id;
    END IF;

    IF p_subscription_id IS NOT NULL AND svc_id IS NOT NULL THEN
        UPDATE paddle_subscriptions
        SET service_id = COALESCE(paddle_subscriptions.service_id, svc_id),
            is_sandbox = (paddle_subscriptions.is_sandbox OR p_is_sandbox),
            updated_at = NOW()
        WHERE subscription_id = p_subscription_id;
    END IF;

    RETURN QUERY SELECT inv.id, svc_id, resolved_user_id, true;
END;
$$;

DROP FUNCTION IF EXISTS admin_counts();
CREATE FUNCTION admin_counts() RETURNS TABLE (
  users bigint, active_users bigint, pending_users bigint, suspended_users bigint, new_users_30d bigint,
  services bigint, active_services bigint, pending_services bigint,
  deployments bigint, live_deployments bigint, building_deployments bigint, failed_deployments bigint,
  invoices bigint, unpaid_invoices bigint, overdue_invoices bigint,
  revenue_month numeric, revenue_total numeric, outstanding numeric,
  revenue_month_usd numeric, revenue_total_usd numeric, outstanding_usd numeric,
  stale_pending_users bigint, pilot_claimed bigint, pilot_remaining bigint,
  sandbox_paid_invoices bigint, sandbox_revenue_try numeric, sandbox_revenue_usd numeric, sandbox_revenue_eur numeric
) LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
SELECT
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status <> 'DELETED'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status='ACTIVE'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE AND status='PENDING_VERIFICATION'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status='SUSPENDED'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND created_at >= NOW()-INTERVAL '30 days'),
  (SELECT count(*) FROM services WHERE status <> 'TERMINATED' AND NOT is_sandbox),
  (SELECT count(*) FROM services WHERE status='ACTIVE' AND NOT is_sandbox),
  (SELECT count(*) FROM services WHERE status IN ('PENDING','PROVISIONING') AND NOT is_sandbox),
  (SELECT count(*) FROM deployments),
  (SELECT count(*) FROM deployments WHERE status='LIVE'),
  (SELECT count(*) FROM deployments WHERE status IN ('QUEUED','BUILDING','STARTING')),
  (SELECT count(*) FROM deployments WHERE status='FAILED'),
  (SELECT count(*) FROM invoices WHERE NOT is_sandbox),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND due_at<NOW() AND NOT is_sandbox),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND currency='TRY' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND currency='USD' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND currency='USD'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox AND currency='USD'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE
     AND status='PENDING_VERIFICATION' AND created_at < NOW()-interval '72 hours'),
  (SELECT count(*) FROM design_partner_pilots),
  (SELECT GREATEST(0, 3-count(*)) FROM design_partner_pilots),
  (SELECT count(*) FROM invoices WHERE status='PAID' AND is_sandbox),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND is_sandbox AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND is_sandbox AND currency='USD'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND is_sandbox AND currency='EUR');
$$;

CREATE OR REPLACE FUNCTION admin_eur_invoice_totals() RETURNS TABLE(revenue_month_eur numeric, revenue_total_eur numeric, outstanding_eur numeric)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
  SELECT
    COALESCE(sum(total) FILTER(WHERE status='PAID' AND paid_at>=date_trunc('month',NOW())), 0),
    COALESCE(sum(total) FILTER(WHERE status='PAID'), 0),
    COALESCE(sum(total) FILTER(WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0), 0)
  FROM invoices
  WHERE currency='EUR' AND NOT is_sandbox;
$$;

CREATE OR REPLACE FUNCTION admin_revenue_months(p_months integer DEFAULT 12)
RETURNS TABLE(month timestamptz, currency text, paid_total numeric, invoice_count bigint)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT date_trunc('month', i.paid_at), i.currency::text, COALESCE(sum(i.total), 0), count(*)
  FROM invoices i
  WHERE i.status = 'PAID'
    AND NOT i.is_sandbox
    AND i.paid_at >= date_trunc('month', NOW()) - ((GREATEST(p_months, 1) - 1) || ' months')::interval
  GROUP BY 1, 2
  ORDER BY 1 DESC, 2;
$$;

DROP FUNCTION IF EXISTS admin_list_invoices(integer, integer, text);
CREATE FUNCTION admin_list_invoices(
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0,
    p_status text DEFAULT NULL
)
RETURNS TABLE (
    id uuid, number text, user_id uuid, user_email text,
    status text, currency text,
    subtotal numeric, tax_rate numeric, tax_amount numeric, total numeric,
    issued_at timestamptz, due_at timestamptz, paid_at timestamptz,
    service_id uuid, description text, is_sandbox boolean
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT
        i.id, i.number::text, i.user_id, u.email::text,
        i.status::text, i.currency::text,
        i.subtotal, i.tax_rate, i.tax_amount, i.total,
        i.issued_at, i.due_at, i.paid_at,
        i.service_id,
        (SELECT il.description::text FROM invoice_lines il
          WHERE il.invoice_id = i.id ORDER BY il.sort_order, il.id LIMIT 1),
        i.is_sandbox
    FROM invoices i
    JOIN users u ON u.id = i.user_id
    WHERE (p_status IS NULL OR i.status = p_status)
      AND (p_status IS NOT NULL OR (i.status <> 'CANCELLED' AND i.cancelled_at IS NULL))
      AND (i.status <> 'UNPAID' OR (i.cancelled_at IS NULL AND i.total > 0))
    ORDER BY i.issued_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

DROP FUNCTION IF EXISTS admin_list_services(integer, integer, text);
CREATE FUNCTION admin_list_services(
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0,
    p_status text DEFAULT NULL
)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, user_name text,
    plan_id text, plan_name jsonb, plan_kind text,
    label text, status text, billing_cycle text,
    unit_price numeric, currency text,
    started_at timestamptz, period_ends_at timestamptz, created_at timestamptz,
    deployment_count bigint, is_sandbox boolean
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT
        s.id, s.user_id, u.email::text,
        NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
        s.plan_id::text, p.name, p.kind::text,
        s.label::text, s.status::text, s.billing_cycle::text,
        s.unit_price, s.currency::text,
        s.started_at, s.period_ends_at, s.created_at,
        (SELECT count(*) FROM deployments d WHERE d.service_id = s.id),
        s.is_sandbox
    FROM services s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE CASE
        WHEN p_status IS NULL THEN s.status <> 'TERMINATED'
        ELSE s.status = p_status
    END
    ORDER BY s.created_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

REVOKE ALL ON FUNCTION paddle_upsert_subscription(text, text, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_upsert_subscription(text, text, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean, uuid, boolean) TO hosting_app;

REVOKE ALL ON FUNCTION paddle_record_transaction_completed(text, text, uuid, text, uuid, text, text, text, text, text, numeric, numeric, numeric, timestamptz, timestamptz, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_record_transaction_completed(text, text, uuid, text, uuid, text, text, text, text, text, numeric, numeric, numeric, timestamptz, timestamptz, text, boolean) TO hosting_app;

REVOKE ALL ON FUNCTION admin_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_counts() TO hosting_app;

REVOKE ALL ON FUNCTION admin_eur_invoice_totals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_eur_invoice_totals() TO hosting_app;

REVOKE ALL ON FUNCTION admin_revenue_months(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_revenue_months(integer) TO hosting_app;

REVOKE ALL ON FUNCTION admin_list_invoices(integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_invoices(integer, integer, text) TO hosting_app;

REVOKE ALL ON FUNCTION admin_list_services(integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_services(integer, integer, text) TO hosting_app;

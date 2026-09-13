-- 039 — Yönetici tarafından havale onayı ve müşteriye promosyon hizmeti.
-- Her iki işlem de yalnız hassas admin rotalarından çağrılır; veritabanı
-- ayrıca admin kimliğini doğrular ve finansal değişiklikleri atomik yapar.

CREATE OR REPLACE FUNCTION admin_mark_invoice_paid(
    p_admin_id uuid,
    p_invoice_id uuid,
    p_reference text
)
RETURNS invoices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result invoices;
    changed boolean;
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;
    IF length(trim(COALESCE(p_reference, ''))) < 3 OR length(trim(p_reference)) > 120 THEN
        RAISE EXCEPTION 'INVALID_PAYMENT_REFERENCE';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM invoices WHERE id = p_invoice_id AND status = 'UNPAID' AND total > 0) THEN
        RAISE EXCEPTION 'INVOICE_NOT_UNPAID';
    END IF;

    SELECT invoice_mark_paid(
        p_invoice_id, 'BANK_TRANSFER', 'ADMIN_MANUAL', trim(p_reference)
    ) INTO changed;
    IF NOT changed THEN RAISE EXCEPTION 'INVOICE_ALREADY_PAID'; END IF;

    SELECT * INTO result FROM invoices WHERE id = p_invoice_id;
    RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION admin_grant_complimentary_service(
    p_admin_id uuid,
    p_user_id uuid,
    p_plan_id text,
    p_label text,
    p_duration text DEFAULT 'LIFETIME'
)
RETURNS services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    selected_plan plans;
    result services;
    inv_id uuid;
    period_end timestamptz;
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'ACTIVE_USER_REQUIRED';
    END IF;
    IF p_duration NOT IN ('MONTH', 'YEAR', 'LIFETIME') THEN
        RAISE EXCEPTION 'INVALID_GRANT_DURATION';
    END IF;
    IF length(trim(COALESCE(p_label, ''))) > 100 THEN
        RAISE EXCEPTION 'INVALID_SERVICE_LABEL';
    END IF;

    SELECT * INTO selected_plan FROM plans WHERE id = p_plan_id AND active = true;
    IF selected_plan.id IS NULL THEN RAISE EXCEPTION 'PLAN_NOT_FOUND'; END IF;

    period_end := CASE p_duration
        WHEN 'MONTH' THEN NOW() + interval '1 month'
        WHEN 'YEAR' THEN NOW() + interval '1 year'
        ELSE NULL
    END;

    INSERT INTO services (
        user_id, plan_id, label, status, billing_cycle, unit_price, currency,
        cpu_limit, memory_mb, disk_gb, app_quota, discount_percent,
        started_at, period_ends_at
    ) VALUES (
        p_user_id, selected_plan.id, NULLIF(trim(COALESCE(p_label, '')), ''),
        'ACTIVE', CASE WHEN p_duration = 'YEAR' THEN 'YEARLY' ELSE 'MONTHLY' END,
        0, selected_plan.currency, selected_plan.cpu_limit, selected_plan.memory_mb,
        selected_plan.disk_gb, selected_plan.app_quota, 100, NOW(), period_end
    ) RETURNING * INTO result;

    INSERT INTO invoices (
        user_id, service_id, number, status, currency, subtotal, tax_rate,
        tax_amount, total, period_start, period_end, due_at, paid_at
    ) VALUES (
        p_user_id, result.id, next_invoice_number(), 'PAID', selected_plan.currency,
        0, 20, 0, 0, NOW(), period_end, NOW(), NOW()
    ) RETURNING id INTO inv_id;

    INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
    VALUES (inv_id, 'Yönetici promosyonu — ' || COALESCE(selected_plan.name->>'tr', selected_plan.id), 1, 0, 0);
    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (inv_id, p_user_id, 0, selected_plan.currency, 'ADMIN_GRANT', 'DEPLOYVERA', p_admin_id::text);

    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION admin_mark_invoice_paid(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_mark_invoice_paid(uuid, uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text) TO hosting_app;

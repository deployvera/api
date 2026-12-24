-- 162 — Canlı plan fiyatlarını Paddle kataloğuyla eşitle (KDV dahil), Paddle 100% admin test indirimi ekle,
-- indirimli tutarları fatura/hizmet kayıtlarına tam yansıt ve ücretsiz/sandbox indirimli ödemeleri gelirden hariç tut.

-- 1) Yıllık toplam sütunları (Paddle'daki 10 aylık paket toplamları: 1990 / 3990 / 8990 TL; 70 / 150 / 350 USD)
ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS yearly_total NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS yearly_total_usd NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS yearly_total_eur NUMERIC(10, 2);

UPDATE plans AS p
SET monthly_price      = v.try_monthly,
    yearly_price       = v.try_yearly_eq,
    yearly_total       = v.try_yearly_total,
    monthly_price_usd  = v.usd_monthly,
    yearly_price_usd   = v.usd_yearly_eq,
    yearly_total_usd   = v.usd_yearly_total,
    monthly_price_eur  = v.eur_monthly,
    yearly_price_eur   = v.eur_yearly_eq,
    yearly_total_eur   = v.eur_yearly_total,
    updated_at         = NOW()
FROM (VALUES
    ('container-free',     0.00,   0.00,    0.00,  0.00,  0.00,   0.00,  0.00,  0.00,   0.00),
    ('container-basic',    190.00, 165.83, 1990.00, 7.00,  5.83,  70.00,  6.50,  5.42,  65.00),
    ('container-standard', 399.00, 332.50, 3990.00, 15.00, 12.50, 150.00, 14.00, 11.67, 140.00),
    ('container-pro',      899.00, 749.17, 8990.00, 35.00, 29.17, 350.00, 32.00, 26.67, 320.00)
) AS v(id, try_monthly, try_yearly_eq, try_yearly_total, usd_monthly, usd_yearly_eq, usd_yearly_total, eur_monthly, eur_yearly_eq, eur_yearly_total)
WHERE p.id = v.id;

-- 2) Yönetici %100 test indirimi kaydı (canlı Paddle ID)
INSERT INTO paddle_discount_config (key, discount_id)
VALUES
    ('founder', 'dsc_replaceme'),
    ('admin_test_free', 'dsc_replaceme')
ON CONFLICT (key) DO UPDATE
    SET discount_id = EXCLUDED.discount_id,
        updated_at  = NOW();

CREATE OR REPLACE FUNCTION paddle_admin_test_discount_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT discount_id FROM paddle_discount_config WHERE key = 'admin_test_free' LIMIT 1;
$$;

REVOKE ALL ON FUNCTION paddle_admin_test_discount_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_admin_test_discount_id() TO hosting_app;

-- 3) Faturalarda indirim takibi ve ücretsiz-indirim ayrımı
ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS discount_id text,
    ADD COLUMN IF NOT EXISTS discount_amount numeric(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_free_discount boolean NOT NULL DEFAULT false;

-- Geçmişte sıfır tutarla kapanmış ücretsiz/test faturalarını işaretle
UPDATE invoices
SET is_free_discount = true,
    updated_at = NOW()
WHERE status = 'PAID'
  AND total <= 0
  AND is_free_discount = false;

-- 4) Abonelik güncellemesi: varsa Paddle'dan gelen indirimli gerçek fiyatı/yüzdeyi kullan
DROP FUNCTION IF EXISTS paddle_upsert_subscription(
    text, text, uuid, text, text, text, text, text, text, text,
    timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean, uuid, boolean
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
    p_is_sandbox boolean DEFAULT false,
    p_unit_price numeric DEFAULT NULL,
    p_discount_percent numeric DEFAULT NULL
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
    eff_currency text := upper(COALESCE(NULLIF(trim(p_currency_code), ''), 'USD'));
    grant_access boolean := normalized_status IN ('active', 'trialing');
    revoke_access boolean := normalized_status IN ('canceled', 'paused') OR (p_revoke_on_past_due AND normalized_status = 'past_due');
    stop_flag boolean := false;
    catalog_price numeric(10, 2);
    effective_unit_price numeric(10, 2);
    effective_discount_pct numeric(5, 2);
    free_grant boolean := false;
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

    catalog_price := CASE
        WHEN plan_row.id IS NULL THEN 0
        WHEN eff_currency = 'EUR' THEN COALESCE(CASE WHEN cycle = 'YEARLY' THEN COALESCE(plan_row.yearly_total_eur, plan_row.yearly_price_eur * 12) ELSE plan_row.monthly_price_eur END, 0)
        WHEN eff_currency = 'TRY' THEN COALESCE(CASE WHEN cycle = 'YEARLY' THEN COALESCE(plan_row.yearly_total, plan_row.yearly_price * 12) ELSE plan_row.monthly_price END, 0)
        ELSE COALESCE(CASE WHEN cycle = 'YEARLY' THEN COALESCE(plan_row.yearly_total_usd, plan_row.yearly_price_usd * 12) ELSE plan_row.monthly_price_usd END, 0)
    END;
    effective_discount_pct := LEAST(100, GREATEST(0, COALESCE(p_discount_percent, 0)));
    effective_unit_price := GREATEST(0, COALESCE(
        p_unit_price,
        CASE WHEN effective_discount_pct > 0 THEN ROUND(catalog_price * (1 - effective_discount_pct / 100.0), 2) ELSE catalog_price END
    ));
    free_grant := (effective_unit_price <= 0 AND effective_discount_pct >= 100);

    IF svc_id IS NULL AND plan_row.id IS NOT NULL AND grant_access THEN
        INSERT INTO services (
            user_id, plan_id, label, status, billing_cycle, unit_price, currency,
            cpu_limit, memory_mb, disk_gb, app_quota, discount_percent, is_complimentary_grant,
            is_trial, started_at, period_ends_at, payment_provider, paddle_subscription_id, is_sandbox
        ) VALUES (
            resolved_user_id, plan_row.id, NULLIF(trim(COALESCE(p_service_label, '')), ''),
            'ACTIVE', cycle, effective_unit_price, eff_currency,
            plan_row.cpu_limit, plan_row.memory_mb, plan_row.disk_gb, plan_row.app_quota,
            effective_discount_pct, free_grant,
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
                unit_price = CASE WHEN p_unit_price IS NOT NULL THEN p_unit_price ELSE s.unit_price END,
                discount_percent = CASE WHEN p_discount_percent IS NOT NULL THEN effective_discount_pct ELSE s.discount_percent END,
                is_complimentary_grant = (s.is_complimentary_grant OR free_grant),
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
        COALESCE(p_price_id, ''), COALESCE(p_product_id, ''), cycle, eff_currency,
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

-- 5) Tamamlanan işlem: indirimli fatura ve hizmet tutarlarını tam yansıt, %100 indirimde is_free_discount=true işle
DROP FUNCTION IF EXISTS paddle_record_transaction_completed(
    text, text, uuid, text, uuid, text, text, text, text, text,
    numeric, numeric, numeric, timestamptz, timestamptz, text, boolean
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
    p_is_sandbox boolean DEFAULT false,
    p_discount_id text DEFAULT NULL,
    p_discount_amount numeric DEFAULT 0,
    p_discount_percent numeric DEFAULT NULL,
    p_is_free_discount boolean DEFAULT false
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
    eff_currency text := upper(COALESCE(NULLIF(trim(p_currency_code), ''), 'USD'));
    existing_started timestamptz;
    desc_text text;
    clean_discount_id text := NULLIF(trim(COALESCE(p_discount_id, '')), '');
    eff_total numeric(10, 2) := GREATEST(0, COALESCE(p_total, p_subtotal, 0));
    eff_tax numeric(10, 2) := GREATEST(0, COALESCE(p_tax, 0));
    eff_subtotal numeric(10, 2) := GREATEST(0, COALESCE(p_total, p_subtotal, 0) - GREATEST(0, COALESCE(p_tax, 0)));
    eff_discount_amt numeric(10, 2) := GREATEST(0, COALESCE(p_discount_amount, 0));
    eff_tax_rate numeric(5, 2) := CASE
        WHEN (GREATEST(0, COALESCE(p_total, p_subtotal, 0) - GREATEST(0, COALESCE(p_tax, 0)))) > 0 AND GREATEST(0, COALESCE(p_tax, 0)) > 0
        THEN ROUND((GREATEST(0, COALESCE(p_tax, 0)) / (GREATEST(0, COALESCE(p_total, p_subtotal, 0) - GREATEST(0, COALESCE(p_tax, 0))))) * 100, 2)
        ELSE 0
    END;
    free_discount boolean := (COALESCE(p_is_free_discount, false) OR eff_total <= 0);
    eff_discount_pct numeric(5, 2) := CASE
        WHEN free_discount THEN 100
        WHEN p_discount_percent IS NOT NULL THEN LEAST(100, GREATEST(0, p_discount_percent))
        ELSE NULL
    END;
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

        -- Ödenen gerçek tutarı/indirimi faturaya ve hizmete işaretle (önceden liste fiyatıyla açılmış olsa bile).
        UPDATE invoices i
        SET subtotal = CASE WHEN eff_discount_amt > 0 OR clean_discount_id IS NOT NULL OR free_discount THEN eff_subtotal ELSE i.subtotal END,
            tax_rate = CASE WHEN eff_discount_amt > 0 OR clean_discount_id IS NOT NULL OR free_discount THEN eff_tax_rate ELSE i.tax_rate END,
            tax_amount = CASE WHEN eff_discount_amt > 0 OR clean_discount_id IS NOT NULL OR free_discount THEN eff_tax ELSE i.tax_amount END,
            total = CASE WHEN eff_discount_amt > 0 OR clean_discount_id IS NOT NULL OR free_discount THEN eff_total ELSE i.total END,
            currency = eff_currency,
            discount_id = COALESCE(clean_discount_id, i.discount_id),
            discount_amount = GREATEST(i.discount_amount, eff_discount_amt),
            is_free_discount = (i.is_free_discount OR free_discount),
            is_sandbox = (i.is_sandbox OR p_is_sandbox),
            updated_at = NOW()
        WHERE i.id = inv.id;

        IF eff_discount_amt > 0 OR clean_discount_id IS NOT NULL OR free_discount THEN
            UPDATE invoice_lines il
            SET unit_price = eff_subtotal,
                total = eff_subtotal
            WHERE il.invoice_id = inv.id
              AND il.id = (SELECT il2.id FROM invoice_lines il2 WHERE il2.invoice_id = inv.id ORDER BY il2.sort_order, il2.id LIMIT 1);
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
                unit_price = CASE WHEN eff_discount_amt > 0 OR clean_discount_id IS NOT NULL OR free_discount THEN eff_total ELSE s.unit_price END,
                discount_percent = COALESCE(eff_discount_pct, s.discount_percent),
                is_complimentary_grant = (s.is_complimentary_grant OR free_discount),
                is_sandbox = (s.is_sandbox OR p_is_sandbox),
                updated_at = NOW()
            WHERE s.id = inv.service_id;
        END IF;
        IF invoice_mark_paid(inv.id, 'CARD', 'paddle', p_transaction_id) THEN
            IF p_is_sandbox THEN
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
            cpu_limit, memory_mb, disk_gb, app_quota, discount_percent, is_complimentary_grant,
            is_trial, started_at, period_ends_at, payment_provider, paddle_subscription_id, is_sandbox
        ) VALUES (
            resolved_user_id, plan_row.id, NULLIF(trim(COALESCE(p_service_label, '')), ''),
            'ACTIVE', cycle, eff_total, eff_currency,
            plan_row.cpu_limit, plan_row.memory_mb, plan_row.disk_gb, plan_row.app_quota,
            COALESCE(eff_discount_pct, 0), free_discount,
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
        discount_id, discount_amount, is_free_discount,
        period_start, period_end, due_at, billing_kind, paid_at, is_sandbox
    ) VALUES (
        resolved_user_id, svc_id, inv_number, 'PAID', eff_currency,
        eff_subtotal,
        eff_tax_rate,
        eff_tax,
        eff_total,
        clean_discount_id,
        eff_discount_amt,
        free_discount,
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
            unit_price = eff_total,
            discount_percent = COALESCE(eff_discount_pct, s.discount_percent),
            is_complimentary_grant = (s.is_complimentary_grant OR free_discount),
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

-- 6) Canlı gelir ve sipariş sayımlarından sandbox YANINDA %100 indirimli / ₺0 test ödemelerini de hariç tut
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
  (SELECT count(*) FROM invoices WHERE NOT is_sandbox AND NOT is_free_discount),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND due_at<NOW() AND NOT is_sandbox),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='TRY' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='USD' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='USD'),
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
    COALESCE(sum(total) FILTER(WHERE status='PAID' AND NOT is_free_discount AND total>0 AND paid_at>=date_trunc('month',NOW())), 0),
    COALESCE(sum(total) FILTER(WHERE status='PAID' AND NOT is_free_discount AND total>0), 0),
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
    AND NOT i.is_free_discount
    AND i.total > 0
    AND i.paid_at >= date_trunc('month', NOW()) - ((GREATEST(p_months, 1) - 1) || ' months')::interval
  GROUP BY 1, 2
  ORDER BY 1 DESC, 2;
$$;

REVOKE ALL ON FUNCTION paddle_upsert_subscription(text, text, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean, uuid, boolean, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_upsert_subscription(text, text, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, timestamptz, text, timestamptz, text, boolean, uuid, boolean, numeric, numeric) TO hosting_app;

REVOKE ALL ON FUNCTION paddle_record_transaction_completed(text, text, uuid, text, uuid, text, text, text, text, text, numeric, numeric, numeric, timestamptz, timestamptz, text, boolean, text, numeric, numeric, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_record_transaction_completed(text, text, uuid, text, uuid, text, text, text, text, text, numeric, numeric, numeric, timestamptz, timestamptz, text, boolean, text, numeric, numeric, boolean) TO hosting_app;

REVOKE ALL ON FUNCTION admin_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_counts() TO hosting_app;

REVOKE ALL ON FUNCTION admin_eur_invoice_totals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_eur_invoice_totals() TO hosting_app;

REVOKE ALL ON FUNCTION admin_revenue_months(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_revenue_months(integer) TO hosting_app;

-- 7) Kullanıcı son giriş ve son aktif kullanım zamanı
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at timestamptz;

UPDATE users u
SET last_active_at = COALESCE(
    NULLIF(GREATEST(
        COALESCE((SELECT max(le.created_at) FROM login_events le WHERE le.user_id = u.id AND le.success), '-infinity'::timestamptz),
        COALESCE(u.last_seen_at, '-infinity'::timestamptz),
        COALESCE(u.updated_at, u.created_at)
    ), '-infinity'::timestamptz),
    u.created_at
)
WHERE u.last_active_at IS NULL;

CREATE OR REPLACE FUNCTION auth_touch_user_activity(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE users
    SET last_active_at = NOW()
    WHERE id = p_user_id
      AND (last_active_at IS NULL OR last_active_at < NOW() - interval '60 seconds');
END;
$$;

REVOKE ALL ON FUNCTION auth_touch_user_activity(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_touch_user_activity(uuid) TO hosting_app;

DROP FUNCTION IF EXISTS admin_list_users(integer, integer, text, text);
CREATE FUNCTION admin_list_users(
    p_limit integer DEFAULT 50, p_offset integer DEFAULT 0,
    p_search text DEFAULT NULL, p_scope text DEFAULT 'VERIFIED'
)
RETURNS TABLE (
    id uuid, email text, name text, surname text, role text, status text,
    email_verified boolean, phone_verified boolean,
    created_at timestamptz, service_count bigint, github_login text,
    last_login_at timestamptz, last_active_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text, u.role::text,
           u.status::text, u.email_verified, u.phone_verified, u.created_at,
           (SELECT count(*) FROM services s WHERE s.user_id = u.id), gh.github_login::text,
           (SELECT max(le.created_at) FROM login_events le WHERE le.user_id = u.id AND le.success),
           u.last_active_at
    FROM users u LEFT JOIN github_connections gh ON gh.user_id = u.id
    WHERE (
      upper(COALESCE(p_scope, 'VERIFIED')) = 'ALL'
      OR (upper(COALESCE(p_scope, 'VERIFIED')) = 'PENDING' AND u.role = 'user'
          AND u.status = 'PENDING_VERIFICATION' AND u.email_verified IS FALSE)
      OR (upper(COALESCE(p_scope, 'VERIFIED')) = 'VERIFIED' AND u.status <> 'DELETED'
          AND (u.role = 'admin' OR u.email_verified IS TRUE))
    ) AND (p_search IS NULL OR u.email ILIKE '%' || p_search || '%'
      OR coalesce(u.name, '') ILIKE '%' || p_search || '%'
      OR coalesce(u.surname, '') ILIKE '%' || p_search || '%'
      OR coalesce(gh.github_login, '') ILIKE '%' || p_search || '%')
    ORDER BY (u.role = 'admin') DESC, u.created_at DESC
    LIMIT greatest(1, least(p_limit, 200)) OFFSET greatest(0, p_offset);
$$;
REVOKE ALL ON FUNCTION admin_list_users(integer, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_users(integer, integer, text, text) TO hosting_app;

DROP FUNCTION IF EXISTS admin_get_user(uuid);
CREATE FUNCTION admin_get_user(p_user_id uuid)
RETURNS TABLE (
    id uuid, email text, name text, surname text, phone text, address text,
    city text, country text, zip text, role text, status text,
    birthdate date, gender text, social_security_number text,
    email_verified boolean, phone_verified boolean,
    created_at timestamptz, updated_at timestamptz,
    last_login_at timestamptz, last_active_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text, u.phone::text,
           u.address::text, u.city::text, u.country::text, u.zip::text,
           u.role::text, u.status::text, u.birthdate, u.gender::text,
           u.social_security_number::text, u.email_verified, u.phone_verified,
           u.created_at, u.updated_at,
           (SELECT max(le.created_at) FROM login_events le WHERE le.user_id = u.id AND le.success),
           u.last_active_at
    FROM users u WHERE u.id = p_user_id;
$$;
REVOKE ALL ON FUNCTION admin_get_user(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_get_user(uuid) TO hosting_app;

-- 8) İlk kurulum / onboarding nudge: hiç dağıtımı olmayan (ücretsiz servisi alıp ilerleyemeyen dahil) kullanıcılara
-- kendi dilinde (bilinmiyorsa en) "yardıma ihtiyacın varsa sormaktan çekinme" notu gönderir.
CREATE OR REPLACE FUNCTION claim_onboarding_nudges(p_delay_minutes integer)
RETURNS TABLE (recipient_id uuid, recipient_email text, recipient_name text, recipient_language text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ONBOARDING_NUDGE_SERVER_ONLY';
    END IF;
    IF p_delay_minutes IS NULL OR p_delay_minutes < 5 OR p_delay_minutes > 1440 THEN
        RAISE EXCEPTION 'INVALID_ONBOARDING_NUDGE_DELAY';
    END IF;

    DELETE FROM onboarding_nudges WHERE verified_at < now() - interval '90 days';

    UPDATE onboarding_nudges SET attempted_at = now(), outcome = 'SKIPPED_STALE'
    WHERE attempted_at IS NULL AND verified_at < now() - interval '24 hours';

    RETURN QUERY
    WITH due AS (
        SELECT n.user_id FROM onboarding_nudges n
        WHERE n.attempted_at IS NULL
          AND n.verified_at <= now() - make_interval(mins => p_delay_minutes)
        ORDER BY n.verified_at
        LIMIT 20
        FOR UPDATE SKIP LOCKED
    ), judged AS (
        SELECT u.id,
            u.email::text AS email,
            u.name::text AS name,
            COALESCE(
                NULLIF(lower(trim(u.preferred_language)), ''),
                CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'tr' ELSE 'en' END
            ) AS lang,
            CASE
                WHEN u.status <> 'ACTIVE' OR u.email_verified IS NOT TRUE THEN 'SKIPPED_INACTIVE'
                WHEN EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = u.id) THEN 'SKIPPED_ACTIVE'
                WHEN EXISTS (
                    SELECT 1 FROM auth_mail_suppressions m
                    WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
                ) OR EXISTS (
                    SELECT 1 FROM newsletter_opt_outs o WHERE o.email = lower(btrim(u.email))
                ) THEN 'SKIPPED_SUPPRESSED'
                ELSE 'CLAIMED'
            END AS verdict
        FROM due JOIN users u ON u.id = due.user_id
    ), marked AS (
        UPDATE onboarding_nudges n SET attempted_at = now(), outcome = judged.verdict
        FROM judged WHERE n.user_id = judged.id
        RETURNING n.user_id
    )
    SELECT judged.id, judged.email, judged.name, judged.lang
    FROM judged JOIN marked ON marked.user_id = judged.id
    WHERE judged.verdict = 'CLAIMED';
END;
$$;
REVOKE ALL ON FUNCTION claim_onboarding_nudges(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_onboarding_nudges(integer) TO hosting_app;

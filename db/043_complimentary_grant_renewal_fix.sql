-- 041 — Admin tarafından bağışlanan (complimentary) hizmetlerin yenileme
-- faturasını kilitlenmeden ödeyebilmesi.
--
-- 032, `invoice_mark_paid`'i ₺0 faturalarda çağıran hesap admin DEĞİLSE
-- reddedecek şekilde sıkılaştırmıştı. Ama 039'daki
-- `admin_grant_complimentary_service` tam tersini yapıyor: SIRADAN bir
-- müşteriye ₺0 unit_price'lı ACTIVE hizmet açıyor. O müşterinin bir
-- sonraki yenileme faturası (billing cron, invoiceForService →
-- invoice_mark_paid) da ₺0 gelir ve 032'nin kısıtı onu FREE_PAYMENT_FORBIDDEN
-- ile reddeder — hizmet süresiz ödenemez kalır ve sonunda askıya alınır.
--
-- Çözüm: "bu ₺0 fatura meşru mu" kararını kullanıcının ROLÜNE değil,
-- hizmetin GERÇEKTEN admin tarafından bağışlanıp bağışlanmadığına
-- bağlıyoruz. Bu bayrağı yalnız `admin_grant_complimentary_service`
-- (SECURITY DEFINER, admin kimliğini kendi içinde doğrulayan) satırı
-- INSERT ederken açabiliyor; uygulama katmanından elle değiştirilemez.

ALTER TABLE services
    ADD COLUMN IF NOT EXISTS is_complimentary_grant BOOLEAN NOT NULL DEFAULT false;

-- Geriye dönük: 039'un daha önce açtığı bağışları da işaretle. discount_percent
-- = 100 bugüne kadar yalnız bu fonksiyon tarafından yazılıyor (kurucu indirimi
-- claim_founder_discount() sabit 50 döndürür, hiçbir yol 100 üretmez).
UPDATE services
SET is_complimentary_grant = true
WHERE discount_percent = 100 AND unit_price = 0;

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
            started_at = COALESCE(started_at, NOW()),
            period_ends_at = COALESCE(inv.period_end, period_ends_at),
            updated_at = NOW()
        WHERE id = inv.service_id AND status IN ('PENDING', 'PROVISIONING', 'ACTIVE', 'SUSPENDED');
    END IF;

    RETURN true;
END;
$$;

-- 039'un bağış fonksiyonu artık bayrağı açıkça set ediyor; discount_percent
-- = 100 sinyaline dolaylı güvenmek yerine bu satır kalıcı gerçeği taşıyor.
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
        is_complimentary_grant, started_at, period_ends_at
    ) VALUES (
        p_user_id, selected_plan.id, NULLIF(trim(COALESCE(p_label, '')), ''),
        'ACTIVE', CASE WHEN p_duration = 'YEAR' THEN 'YEARLY' ELSE 'MONTHLY' END,
        0, selected_plan.currency, selected_plan.cpu_limit, selected_plan.memory_mb,
        selected_plan.disk_gb, selected_plan.app_quota, 100,
        true, NOW(), period_end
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

REVOKE ALL ON FUNCTION invoice_mark_paid(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_mark_paid(uuid, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text) TO hosting_app;

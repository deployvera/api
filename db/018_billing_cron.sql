-- Yenileme faturaları ve vade takibi (cron).
--
-- invoice_mark_paid şimdiye kadar yalnızca PENDING/PROVISIONING hizmeti
-- ACTIVE yapıyordu — ilk siparişi düşünerek yazılmıştı. Yenileme
-- faturası ödendiğinde hizmet zaten ACTIVE'tir, dönemi UZATMASI gerekir.
-- Ayrıca vadesi geçmiş bir faturayı ödemek (askıya alınmış bir hizmeti)
-- yeniden açmalı — kesintinin tek sebebi ödeme olduğu için.
DROP FUNCTION IF EXISTS invoice_mark_paid(uuid, text, text, text);

CREATE FUNCTION invoice_mark_paid(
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
BEGIN
    SELECT * INTO inv FROM invoices WHERE id = p_invoice_id FOR UPDATE;
    IF inv.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı: %', p_invoice_id;
    END IF;

    IF inv.status = 'PAID' THEN
        RETURN false;
    END IF;

    UPDATE invoices
    SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
    WHERE id = p_invoice_id;

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (p_invoice_id, inv.user_id, inv.total, inv.currency, p_method, p_provider, p_provider_ref);

    -- Kapanmış (CANCELLED/TERMINATED) bir hizmet ödemeyle geri açılmaz —
    -- o karar yönetici tarafından ayrıca verilmeli. Diğer her durumda
    -- (PENDING/PROVISIONING ilk kurulum, SUSPENDED ödeme gecikmesi,
    -- ACTIVE yenileme) ödeme hizmeti ACTIVE'e taşır ve dönemi uzatır.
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

REVOKE ALL ON FUNCTION invoice_mark_paid(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_mark_paid(uuid, text, text, text) TO hosting_app;

-- Aynı dönem için iki paralel cron isteği fatura kesmeye çalışsa bile
-- veritabanı son savunma hattı olarak ikinci kaydı reddeder.
CREATE UNIQUE INDEX IF NOT EXISTS invoices_service_period_unique
    ON invoices (service_id, period_start)
    WHERE service_id IS NOT NULL AND period_start IS NOT NULL;

-- ------------------------------------------------------------ cron sorguları ----
--
-- Üçü de sistem genelinde (tüm kullanıcılar) tarıyor; RLS'i aşan
-- SECURITY DEFINER burada da şart. Yalnızca cron sürecine (hosting_app)
-- veriliyor, HTTP'den erişilebilir bir uç noktaları yok.

-- Dönemi p_lead_days içinde bitecek, o dönem için henüz faturası
-- kesilmemiş ACTIVE hizmetler.
CREATE OR REPLACE FUNCTION billing_services_due(p_lead_days integer DEFAULT 3)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, plan_id text, label text,
    billing_cycle text, unit_price numeric, currency text, period_ends_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id, u.email::text, s.plan_id::text, s.label::text,
           s.billing_cycle::text, s.unit_price, s.currency::text, s.period_ends_at
    FROM services s
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + (GREATEST(p_lead_days, 0) || ' days')::interval
      AND NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.service_id = s.id AND i.period_start = s.period_ends_at
      );
$$;

-- Vadesi SON p_within_hours saat içinde geçmiş, hâlâ ödenmemiş faturalar.
-- Pencere sabit due_at'e göre kaydığından her fatura tam olarak BİR kez
-- bu aralığa düşer — ayrı bir "hatırlatıldı" bayrağı gerekmiyor.
CREATE OR REPLACE FUNCTION billing_invoices_overdue_unreminded(p_within_hours integer DEFAULT 24)
RETURNS TABLE (id uuid, number text, user_id uuid, user_email text, service_id uuid)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT i.id, i.number::text, i.user_id, u.email::text, i.service_id
    FROM invoices i
    JOIN users u ON u.id = i.user_id
    WHERE i.status = 'UNPAID'
      AND i.due_at <= NOW()
      AND i.due_at > NOW() - (GREATEST(p_within_hours, 0) || ' hours')::interval;
$$;

-- Vadesi p_grace_days gün geçmiş, hâlâ ödenmemiş faturası olan ve hâlâ
-- ACTIVE olan hizmetler — askıya alınacaklar. Askıya alınınca ACTIVE
-- olmaktan çıkacağı için bir sonraki çalışmada kendiliğinden düşer.
CREATE OR REPLACE FUNCTION billing_services_to_suspend(p_grace_days integer DEFAULT 7)
RETURNS TABLE (id uuid, user_id uuid, user_email text, invoice_id uuid, invoice_number text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT DISTINCT ON (s.id) s.id, s.user_id, u.email::text, i.id, i.number::text
    FROM services s
    JOIN invoices i ON i.service_id = s.id AND i.status = 'UNPAID'
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND i.due_at <= NOW() - (GREATEST(p_grace_days, 0) || ' days')::interval
    ORDER BY s.id, i.due_at ASC;
$$;

REVOKE ALL ON FUNCTION billing_services_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_invoices_overdue_unreminded(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_services_to_suspend(integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION billing_services_due(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_invoices_overdue_unreminded(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_services_to_suspend(integer) TO hosting_app;

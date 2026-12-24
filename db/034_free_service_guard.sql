-- 032 — Ücretsiz hizmet aktivasyonunu veritabanında da yalnız adminle sınırla.
--
-- API ödeme anında rolü zaten yeniden denetliyor. Bu ikinci sınır, ileride
-- yanlış bir job/route invoice_mark_paid çağırsa dahi normal kullanıcının
-- sıfır tutarlı faturayla hizmet etkinleştirmesini engeller.

-- Finansal ve kaynak alanlarının son savunması veritabanıdır. Uygulama veya
-- yönetim ekranındaki doğrulama ileride bozulsa bile negatif tutar/kota
-- kaydedilemez. Mevcut bozuk veri varsa migration sessizce düzeltmek yerine
-- durur ve operatör incelemesi ister.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plans_prices_nonnegative') THEN
        ALTER TABLE plans ADD CONSTRAINT plans_prices_nonnegative
            CHECK (monthly_price >= 0 AND yearly_price >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_billing_resources_valid') THEN
        ALTER TABLE services ADD CONSTRAINT services_billing_resources_valid CHECK (
            unit_price >= 0 AND app_quota > 0
            AND (cpu_limit IS NULL OR cpu_limit > 0)
            AND (memory_mb IS NULL OR memory_mb > 0)
            AND (disk_gb IS NULL OR disk_gb > 0)
        );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_amounts_valid') THEN
        ALTER TABLE invoices ADD CONSTRAINT invoices_amounts_valid CHECK (
            subtotal >= 0 AND tax_rate >= 0 AND tax_rate <= 100
            AND tax_amount >= 0 AND total >= 0
            AND total = subtotal + tax_amount
        );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoice_lines_amounts_valid') THEN
        ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_amounts_valid
            CHECK (quantity > 0 AND unit_price >= 0 AND total >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_amount_nonnegative') THEN
        ALTER TABLE payments ADD CONSTRAINT payments_amount_nonnegative CHECK (amount >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_attempts_amount_positive') THEN
        ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_amount_positive CHECK (amount > 0);
    END IF;
END
$$;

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
        IF account_role IS DISTINCT FROM 'admin' THEN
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

REVOKE ALL ON FUNCTION invoice_mark_paid(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invoice_mark_paid(uuid, text, text, text) TO hosting_app;

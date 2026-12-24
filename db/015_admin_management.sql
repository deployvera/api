-- Yönetici işlemleri: paket düzenleme, hizmet askıya alma, fatura
-- iptal/iade.
--
-- Hepsi SECURITY DEFINER: uygulama rolü (hosting_app) plans'a yalnızca
-- SELECT, services/invoices/payments'a ise RLS altında erişebiliyor.
-- Yetki kontrolü uçlarda (requireAdminUnlocked); işlem admin_audit'e
-- ayrıca yazılıyor (bkz. lib/admin.js logAdmin).

-- Yönetici görünümü: pasif (yayından kaldırılmış) paketler dahil hepsi.
CREATE OR REPLACE FUNCTION admin_list_plans()
RETURNS SETOF plans
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT * FROM plans ORDER BY sort_order, id;
$$;

-- Fiyat, yayın durumu ve kaynak limitlerini günceller.
--
-- Kategori/isim/tür kasıtlı olarak DIŞARIDA: çok dilli ad ve kategori
-- değişimi bir içerik yönetimi işi, burada kapsam dışı bırakıldı. Var
-- olan paketlerin ticari değerlerini düzeltmek için yeterli.
CREATE OR REPLACE FUNCTION admin_update_plan(
    p_plan_id text,
    p_monthly_price numeric,
    p_yearly_price numeric,
    p_active boolean,
    p_cpu_limit numeric DEFAULT NULL,
    p_memory_mb integer DEFAULT NULL,
    p_disk_gb integer DEFAULT NULL,
    p_app_quota integer DEFAULT NULL
)
RETURNS plans
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result plans;
BEGIN
    IF p_monthly_price < 0 OR p_yearly_price < 0 THEN
        RAISE EXCEPTION 'fiyat negatif olamaz';
    END IF;
    IF p_app_quota IS NOT NULL AND p_app_quota < 1 THEN
        RAISE EXCEPTION 'app_quota en az 1 olmalı';
    END IF;

    UPDATE plans SET
        monthly_price = p_monthly_price,
        yearly_price  = p_yearly_price,
        active        = p_active,
        cpu_limit     = p_cpu_limit,
        memory_mb     = p_memory_mb,
        disk_gb       = p_disk_gb,
        app_quota     = COALESCE(p_app_quota, app_quota),
        updated_at    = NOW()
    WHERE id = p_plan_id
    RETURNING * INTO result;

    IF result.id IS NULL THEN
        RAISE EXCEPTION 'plan bulunamadı: %', p_plan_id;
    END IF;
    RETURN result;
END;
$$;

-- Bir hizmeti askıya alır / yeniden açar / kapatır.
--
-- PENDING ve PROVISIONING hedef olarak KABUL EDİLMİYOR: bunlar sistemin
-- kendi yönettiği ara durumlar, yöneticinin elle atayacağı bir şey değil.
CREATE OR REPLACE FUNCTION admin_set_service_status(p_service_id uuid, p_status text)
RETURNS services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result services;
BEGIN
    IF p_status NOT IN ('ACTIVE', 'SUSPENDED', 'CANCELLED', 'TERMINATED') THEN
        RAISE EXCEPTION 'geçersiz durum: %', p_status;
    END IF;

    UPDATE services SET
        status = p_status,
        cancelled_at = CASE
            WHEN p_status IN ('CANCELLED', 'TERMINATED') THEN COALESCE(cancelled_at, NOW())
            ELSE cancelled_at
        END,
        updated_at = NOW()
    WHERE id = p_service_id
    RETURNING * INTO result;

    IF result.id IS NULL THEN
        RAISE EXCEPTION 'hizmet bulunamadı: %', p_service_id;
    END IF;
    RETURN result;
END;
$$;

-- Ödenmemiş, hatalı kesilmiş bir faturayı iptal eder.
--
-- Yalnızca UNPAID'ten: ödenmiş bir fatura burada iptal edilmez, onun
-- yolu admin_refund_invoice — "iptal" ile "iade" farklı muhasebe
-- olayları ve karışmamalı.
CREATE OR REPLACE FUNCTION admin_cancel_invoice(p_invoice_id uuid)
RETURNS invoices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result invoices;
BEGIN
    UPDATE invoices SET status = 'CANCELLED', updated_at = NOW()
    WHERE id = p_invoice_id AND status = 'UNPAID'
    RETURNING * INTO result;

    IF result.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı ya da UNPAID değil: %', p_invoice_id;
    END IF;
    RETURN result;
END;
$$;

-- Ödenmiş bir faturayı iade edilmiş işaretler; ilişkili ödeme kaydını da
-- günceller ki tahsilat raporları faturayla tutarlı kalsın.
CREATE OR REPLACE FUNCTION admin_refund_invoice(p_invoice_id uuid)
RETURNS invoices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result invoices;
BEGIN
    UPDATE invoices SET status = 'REFUNDED', updated_at = NOW()
    WHERE id = p_invoice_id AND status = 'PAID'
    RETURNING * INTO result;

    IF result.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı ya da PAID değil: %', p_invoice_id;
    END IF;

    UPDATE payments SET status = 'REFUNDED'
    WHERE invoice_id = p_invoice_id AND status = 'SUCCEEDED';

    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION admin_list_plans() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_update_plan(text, numeric, numeric, boolean, numeric, integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_set_service_status(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_cancel_invoice(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_refund_invoice(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION admin_list_plans() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_update_plan(text, numeric, numeric, boolean, numeric, integer, integer, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_set_service_status(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_cancel_invoice(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_refund_invoice(uuid) TO hosting_app;

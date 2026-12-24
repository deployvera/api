-- admin_counts()'a fatura sütunlarını geri ekler.
--
-- 008_password_reset_admin.sql bu fonksiyonu invoices tablosu henüz YOKKEN
-- tanımlamıştı (011'de geliyor) ve `LANGUAGE sql` fonksiyonları gövdeyi
-- CREATE anında ayrıştırıp var olmayan tabloya değince hata veriyor — taze
-- bir kurulumda 008 bu yüzden patlıyordu. 008 zaten uygulanmış dosyalarda
-- checksum kilitli olduğundan orada düzeltilemez: fatura sütunları orada
-- 0/NULL placeholder olarak bırakıldı, gerçek sorgu burada tamamlanıyor.
--
-- Zaten 008'i (011'den SONRA, invoices varken) çalıştırmış olan veritabanı
-- için bu, tamamen aynı gövdeyle bir CREATE OR REPLACE — no-op.
CREATE OR REPLACE FUNCTION admin_counts()
RETURNS TABLE (
    users bigint, active_users bigint, pending_users bigint, suspended_users bigint,
    new_users_30d bigint,
    services bigint, active_services bigint, pending_services bigint,
    deployments bigint, live_deployments bigint, building_deployments bigint,
    failed_deployments bigint,
    invoices bigint, unpaid_invoices bigint, overdue_invoices bigint,
    revenue_month numeric, revenue_total numeric, outstanding numeric
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT
        (SELECT count(*) FROM users),
        (SELECT count(*) FROM users WHERE status = 'ACTIVE'),
        (SELECT count(*) FROM users WHERE status = 'PENDING_VERIFICATION'),
        (SELECT count(*) FROM users WHERE status = 'SUSPENDED'),
        (SELECT count(*) FROM users WHERE created_at >= NOW() - INTERVAL '30 days'),
        (SELECT count(*) FROM services),
        (SELECT count(*) FROM services WHERE status = 'ACTIVE'),
        (SELECT count(*) FROM services WHERE status IN ('PENDING', 'PROVISIONING')),
        (SELECT count(*) FROM deployments),
        (SELECT count(*) FROM deployments WHERE status = 'LIVE'),
        (SELECT count(*) FROM deployments WHERE status IN ('QUEUED', 'BUILDING', 'STARTING')),
        (SELECT count(*) FROM deployments WHERE status = 'FAILED'),
        (SELECT count(*) FROM invoices),
        (SELECT count(*) FROM invoices WHERE status = 'UNPAID'),
        (SELECT count(*) FROM invoices WHERE status = 'UNPAID' AND due_at < NOW()),
        -- Ciro faturadan okunuyor, hizmet fiyatından değil: iptal ve iade
        -- edilenler dışarıda kalsın.
        (SELECT COALESCE(sum(total), 0) FROM invoices
          WHERE status = 'PAID' AND paid_at >= date_trunc('month', NOW())),
        (SELECT COALESCE(sum(total), 0) FROM invoices WHERE status = 'PAID'),
        (SELECT COALESCE(sum(total), 0) FROM invoices WHERE status = 'UNPAID');
$$;

REVOKE ALL ON FUNCTION admin_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_counts() TO hosting_app;

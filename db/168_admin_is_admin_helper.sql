-- Migration 168:
-- 167 içindeki admin_list_deployment_reviews() fonksiyonu app_is_admin() çağırıyor,
-- ama bu yardımcı fonksiyon hiçbir migration'da tanımlı değil (repo geçmişinde de
-- hiç yok). Sonuç: GET /admin/feedback her çağrıda
-- "function app_is_admin() does not exist" ile düşer ve ADMIN_FEEDBACK_FAILED döner.
-- 167 sonradan değiştirilmez (migrate.sh checksum kontrolü durdurur); eksik
-- yardımcı burada, ayrı bir migration olarak tanımlanır.
--
-- Yetki kararı: hesabın rolü auth_user_role() ile okunur (admin middleware ile
-- aynı kaynak). Oturum kimliği app_current_user_id() üzerinden gelir.

CREATE OR REPLACE FUNCTION app_is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(auth_user_role(app_current_user_id()) = 'admin', false);
$$;

REVOKE ALL ON FUNCTION app_is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_is_admin() TO hosting_app;

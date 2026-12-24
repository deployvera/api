-- Kullanıcı isterse başarısız uygulama derlemeleri için e-posta alır.
-- Varsayılan açık: mevcut müşteriler önemli dağıtım hatalarını kaçırmaz;
-- ayarlar ekranından tek tıkla kapatılabilir.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS build_failure_notifications BOOLEAN NOT NULL DEFAULT true;

-- RLS açıkken arka plan izleyicisinin yalnızca hareket halindeki kayıtların
-- sahiplerini bulabilmesi için dar kapsamlı yardımcı. Kullanıcı verisi dönmez.
CREATE OR REPLACE FUNCTION transitional_deployment_owners()
RETURNS TABLE (user_id UUID)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT DISTINCT d.user_id
    FROM deployments d
    WHERE d.status IN ('QUEUED', 'BUILDING', 'STARTING')
$$;

REVOKE ALL ON FUNCTION transitional_deployment_owners() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION transitional_deployment_owners() TO hosting_app;

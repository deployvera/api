-- 263 — Silinen proje ve veritabanlarının log saklama süresi: silinmeden 90 gün sonra log arşivi temizlenir.
-- Need: canlı projenin logu süresiz durur; silinenin logu 90 gün sonra gider. Sunucudaki gece işi (scripts/ops/app-logs) neyin, ne zaman silindiğini bilmeli.
-- Design: silinen satırın Coolify uuid'si ve silinme anı burada kalır. Yalnız bu kayıt silmeye yetki verir; tanınmayan uuid'nin logu silinmez.
--   Bağlı (adopted) kaynakta yalnız panel bağı kalkar, uygulama çalışmaya devam eder; kayıt açılmaz.
--   CASCADE ile giden satırlar (hizmet/hesap silme) da tetikleyiciyi çalıştırır. Uygulama rolünün tabloda yetkisi yok.
-- Geri almak: DROP TRIGGER deployments_app_log_deletion ON deployments; DROP TRIGGER managed_databases_app_log_deletion ON managed_databases; DROP FUNCTION record_app_log_deletion(); DROP TABLE deleted_app_logs;
CREATE TABLE IF NOT EXISTS deleted_app_logs (
    app_uuid   text PRIMARY KEY,
    deleted_at timestamptz NOT NULL DEFAULT now(),
    purged_at  timestamptz
);
ALTER TABLE deleted_app_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON deleted_app_logs FROM PUBLIC, hosting_app;

CREATE OR REPLACE FUNCTION record_app_log_deletion()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uuid text := to_jsonb(OLD) ->> TG_ARGV[0];
BEGIN
    IF v_uuid IS NOT NULL AND NOT COALESCE((to_jsonb(OLD) ->> 'adopted')::boolean, false) THEN
        INSERT INTO deleted_app_logs (app_uuid) VALUES (v_uuid)
        ON CONFLICT (app_uuid) DO UPDATE SET deleted_at = now(), purged_at = NULL;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION record_app_log_deletion() FROM PUBLIC;

DROP TRIGGER IF EXISTS deployments_app_log_deletion ON deployments;
CREATE TRIGGER deployments_app_log_deletion AFTER DELETE ON deployments
    FOR EACH ROW EXECUTE FUNCTION record_app_log_deletion('coolify_app_uuid');
DROP TRIGGER IF EXISTS managed_databases_app_log_deletion ON managed_databases;
CREATE TRIGGER managed_databases_app_log_deletion AFTER DELETE ON managed_databases
    FOR EACH ROW EXECUTE FUNCTION record_app_log_deletion('coolify_uuid');

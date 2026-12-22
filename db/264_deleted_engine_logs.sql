-- 264 — Kendi motorumuzda çalışan projenin logları da silinmeden 90 gün sonra temizlenir (263'ün devamı).
-- Need: motordaki konteynerlerin logu Coolify uuid'siyle değil iş yükü adıyla (engine_workload_id, 'dv-…') saklanır; silinme kaydı onu da içermeli.
-- Design: tetikleyici argüman olarak verilen her sütunu kaydeder. Coolify'dan motora geçmiş projede iki kayıt açılır.
-- Geri almak: 263'teki fonksiyonu ve tetikleyiciyi yeniden uygula.
CREATE OR REPLACE FUNCTION record_app_log_deletion()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_column text;
BEGIN
    IF NOT COALESCE((to_jsonb(OLD) ->> 'adopted')::boolean, false) THEN
        FOREACH v_column IN ARRAY TG_ARGV LOOP
            INSERT INTO deleted_app_logs (app_uuid)
            SELECT to_jsonb(OLD) ->> v_column WHERE to_jsonb(OLD) ->> v_column IS NOT NULL
            ON CONFLICT (app_uuid) DO UPDATE SET deleted_at = now(), purged_at = NULL;
        END LOOP;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION record_app_log_deletion() FROM PUBLIC;

DROP TRIGGER IF EXISTS deployments_app_log_deletion ON deployments;
CREATE TRIGGER deployments_app_log_deletion AFTER DELETE ON deployments
    FOR EACH ROW EXECUTE FUNCTION record_app_log_deletion('coolify_app_uuid', 'engine_workload_id');

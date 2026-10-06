-- Panel kapalıyken çalışan uygulamaların çökmesini ve hata sonrası toparlanmayı izle.
CREATE OR REPLACE FUNCTION monitored_deployment_owners()
RETURNS TABLE (user_id UUID)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT DISTINCT d.user_id FROM deployments d
    WHERE d.status IN ('QUEUED', 'BUILDING', 'STARTING', 'LIVE', 'FAILED')
$$;
REVOKE ALL ON FUNCTION monitored_deployment_owners() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION monitored_deployment_owners() TO hosting_app;

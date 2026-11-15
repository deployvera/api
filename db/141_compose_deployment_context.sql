-- Compose dağıtım kapısı (deploy öncesi doğrulama) Coolify uygulama kimliğinden
-- sahibini ve kaynağını bulmak zorunda: tetikleyiciler (webhook, yeniden
-- başlatma, ortam değişikliği) kullanıcı bağlamı olmadan çalışır. Dar,
-- yalnızca okuyan SECURITY DEFINER işlevi; yalnız Compose kayıtlarını döndürür.
CREATE OR REPLACE FUNCTION compose_deployment_context(p_coolify_app_uuid TEXT)
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    source_provider TEXT,
    repo_url TEXT,
    branch TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.source_provider, d.repo_url, d.branch
    FROM deployments d
    WHERE d.coolify_app_uuid = p_coolify_app_uuid
      AND d.coolify_resource_kind = 'APPLICATION'
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION compose_deployment_context(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compose_deployment_context(TEXT) TO hosting_app;

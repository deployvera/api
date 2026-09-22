-- GitHub kaynağını yalnız repo adıyla değil, o dağıtımı oluşturan müşterinin
-- yetkili olduğu GitHub App installation kimliğiyle de bağla. Böylece aynı
-- Coolify sunucusundaki başka bir müşterinin kaynağı yetki kanıtı olamaz.
ALTER TABLE deployments
    ADD COLUMN IF NOT EXISTS source_installation_id BIGINT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'deployments_source_installation_id_positive'
    ) THEN
        ALTER TABLE deployments
            ADD CONSTRAINT deployments_source_installation_id_positive
            CHECK (source_installation_id IS NULL OR source_installation_id > 0);
    END IF;
END
$$;

-- Geçmiş kayıtların hangi installation ile oluşturulduğu kanıtlanamıyor.
-- Kullanıcı ilk manuel dağıtımda yeniden doğrulanıp bağlanana kadar otomatik
-- deploy'u güvenli biçimde kapat.
UPDATE deployments
SET auto_deploy = FALSE, updated_at = NOW()
WHERE source_provider = 'GITHUB'
  AND source_installation_id IS NULL
  AND auto_deploy = TRUE;

DROP FUNCTION IF EXISTS github_push_deployment_targets(TEXT, TEXT);
CREATE OR REPLACE FUNCTION github_push_deployment_targets(
    p_repo_url TEXT,
    p_branch TEXT,
    p_installation_id BIGINT
)
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    coolify_app_uuid TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.coolify_app_uuid
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.source_provider = 'GITHUB'
      AND d.source_installation_id = p_installation_id
      AND lower(trim(trailing '/' FROM d.repo_url)) IN (
              lower(p_repo_url),
              lower(p_repo_url || '.git')
          )
      AND d.branch = p_branch
      AND d.auto_deploy = TRUE
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND s.status = 'ACTIVE'
$$;

REVOKE ALL ON FUNCTION github_push_deployment_targets(TEXT, TEXT, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_push_deployment_targets(TEXT, TEXT, BIGINT) TO hosting_app;

DROP INDEX IF EXISTS deployments_github_push_target_idx;
CREATE INDEX deployments_github_push_target_idx
    ON deployments (
        source_installation_id,
        lower(trim(trailing '/' FROM repo_url)),
        branch
    )
    WHERE source_provider = 'GITHUB'
      AND auto_deploy = TRUE
      AND source_installation_id IS NOT NULL
      AND coolify_app_uuid IS NOT NULL;

DROP FUNCTION IF EXISTS github_auto_deploy_recovery_targets(INTEGER);
CREATE FUNCTION github_auto_deploy_recovery_targets(p_limit INTEGER DEFAULT 100)
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    coolify_app_uuid TEXT,
    repo_url TEXT,
    branch TEXT,
    status TEXT,
    source_installation_id BIGINT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.coolify_app_uuid, d.repo_url, d.branch,
           d.status, d.source_installation_id
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.auto_deploy = TRUE
      AND d.source_provider = 'GITHUB'
      AND d.source_installation_id IS NOT NULL
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND d.repo_url IS NOT NULL
      AND s.status = 'ACTIVE'
    ORDER BY d.updated_at ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)
$$;

REVOKE ALL ON FUNCTION github_auto_deploy_recovery_targets(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_auto_deploy_recovery_targets(INTEGER) TO hosting_app;

CREATE OR REPLACE FUNCTION managed_source_native_auto_deploy_targets()
RETURNS TABLE (
    deployment_id UUID,
    coolify_app_uuid TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.coolify_app_uuid
    FROM deployments d
    WHERE d.source_provider IN ('GITHUB', 'GITLAB')
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
$$;

REVOKE ALL ON FUNCTION managed_source_native_auto_deploy_targets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION managed_source_native_auto_deploy_targets() TO hosting_app;

-- GitLab da aynı yetki sınıfına girer: imzalı webhook tek başına yeterli
-- değildir; hedef kullanıcının güncel proje erişimi API katmanında yeniden
-- doğrulanabilsin diye dar hedef yüzeyi kullanıcı ve repo kimliğini döndürür.
DROP FUNCTION IF EXISTS gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT);
CREATE FUNCTION gitlab_deployment_for_webhook(
    p_secret_hash TEXT,
    p_project_id BIGINT,
    p_branch TEXT
)
RETURNS TABLE (
    deployment_id UUID,
    coolify_app_uuid TEXT,
    user_id UUID,
    repo_url TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.coolify_app_uuid, d.user_id, d.repo_url
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.source_provider = 'GITLAB'
      AND d.source_webhook_secret_hash = p_secret_hash
      AND d.source_project_id = p_project_id
      AND d.branch = p_branch
      AND d.auto_deploy = TRUE
      AND s.status = 'ACTIVE'
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT) TO hosting_app;

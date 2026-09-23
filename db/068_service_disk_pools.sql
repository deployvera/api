-- 068 — Hizmet başına ortak XFS project-quota disk havuzu.
--
-- Aynı service_id içindeki uygulama ve yönetilen veritabanlarının writable
-- layer / Docker volume ağaçları host ajanı tarafından tek project ID altında
-- toplanır. API yalnız ACTIVE + aynı disk snapshot'ı varken her çocuğa hizmet
-- disk hakkının tamamını gösterir; toplam hard limit XFS'te uygulanır.

ALTER TABLE services
  ADD COLUMN IF NOT EXISTS disk_pool_state TEXT NOT NULL DEFAULT 'DISABLED',
  ADD COLUMN IF NOT EXISTS disk_pool_activated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS disk_pool_disk_gb INTEGER,
  ADD COLUMN IF NOT EXISTS disk_pool_error TEXT,
  ADD COLUMN IF NOT EXISTS disk_pool_checked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'services_disk_pool_state_check'
  ) THEN
    ALTER TABLE services ADD CONSTRAINT services_disk_pool_state_check
      CHECK (disk_pool_state IN ('DISABLED', 'ATTACHING', 'ACTIVE', 'ERROR'));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION invalidate_service_disk_pool()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.disk_gb IS DISTINCT FROM NEW.disk_gb THEN
    NEW.disk_pool_state := CASE
      WHEN OLD.disk_pool_state = 'ACTIVE' THEN 'ATTACHING'
      ELSE 'DISABLED'
    END;
    NEW.disk_pool_activated_at := NULL;
    NEW.disk_pool_disk_gb := NULL;
    NEW.disk_pool_error := NULL;
    NEW.disk_pool_checked_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS services_disk_pool_limit_changed ON services;
CREATE TRIGGER services_disk_pool_limit_changed
BEFORE UPDATE OF disk_gb ON services
FOR EACH ROW EXECUTE FUNCTION invalidate_service_disk_pool();

CREATE INDEX IF NOT EXISTS services_disk_pool_state_idx
  ON services (disk_pool_state)
  WHERE disk_pool_state <> 'DISABLED';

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
              lower(p_repo_url), lower(p_repo_url || '.git')
          )
      AND d.branch = p_branch
      AND d.auto_deploy = TRUE
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND s.status = 'ACTIVE'
      AND s.resource_pool_state NOT IN ('ATTACHING', 'ERROR')
      AND s.disk_pool_state NOT IN ('ATTACHING', 'ERROR')
$$;

REVOKE ALL ON FUNCTION github_push_deployment_targets(TEXT, TEXT, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_push_deployment_targets(TEXT, TEXT, BIGINT) TO hosting_app;

CREATE OR REPLACE FUNCTION github_auto_deploy_recovery_targets(p_limit INTEGER DEFAULT 100)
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
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND d.repo_url IS NOT NULL
      AND d.source_installation_id IS NOT NULL
      AND s.status = 'ACTIVE'
      AND s.resource_pool_state NOT IN ('ATTACHING', 'ERROR')
      AND s.disk_pool_state NOT IN ('ATTACHING', 'ERROR')
    ORDER BY d.updated_at ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)
$$;

REVOKE ALL ON FUNCTION github_auto_deploy_recovery_targets(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_auto_deploy_recovery_targets(INTEGER) TO hosting_app;

CREATE OR REPLACE FUNCTION gitlab_deployment_for_webhook(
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
      AND s.resource_pool_state NOT IN ('ATTACHING', 'ERROR')
      AND s.disk_pool_state NOT IN ('ATTACHING', 'ERROR')
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT) TO hosting_app;

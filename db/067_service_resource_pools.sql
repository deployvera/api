-- 067 — Hizmet başına ortak CPU/RAM parent-cgroup yaşam döngüsü.
--
-- API yalnız host uzlaştırıcısının aynı limitlerle slice oluşturduğunu ve
-- mevcut bütün konteynerleri o slice altında doğruladığını gördükten sonra
-- eşit child limitlerinden ortak havuza geçer. Böylece yarım kurulumda her
-- konteynere planın tamamını verip toplam kotayı aşma riski doğmaz.

ALTER TABLE services
  ADD COLUMN IF NOT EXISTS resource_pool_state TEXT NOT NULL DEFAULT 'DISABLED',
  ADD COLUMN IF NOT EXISTS resource_pool_ready_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resource_pool_activated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resource_pool_cpu_limit NUMERIC(4, 2),
  ADD COLUMN IF NOT EXISTS resource_pool_memory_mb INTEGER,
  ADD COLUMN IF NOT EXISTS resource_pool_error TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'services_resource_pool_state_check'
  ) THEN
    ALTER TABLE services ADD CONSTRAINT services_resource_pool_state_check
      CHECK (resource_pool_state IN ('DISABLED', 'READY', 'ATTACHING', 'ACTIVE', 'ERROR'));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION invalidate_service_resource_pool()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.cpu_limit IS DISTINCT FROM NEW.cpu_limit
     OR OLD.memory_mb IS DISTINCT FROM NEW.memory_mb THEN
    -- Daha önce ACTIVE olmuş çocuklar tam plan limitini taşıyor olabilir.
    -- Plan değişiminde onları serbest bırakmak yerine host yeni parent limitini
    -- doğrulayana kadar bütün mutasyonları ATTACHING durumunda durdur.
    NEW.resource_pool_state := CASE
      WHEN OLD.resource_pool_state = 'ACTIVE' THEN 'ATTACHING'
      ELSE 'DISABLED'
    END;
    NEW.resource_pool_ready_at := NULL;
    NEW.resource_pool_activated_at := NULL;
    NEW.resource_pool_cpu_limit := NULL;
    NEW.resource_pool_memory_mb := NULL;
    NEW.resource_pool_error := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS services_resource_pool_limits_changed ON services;
CREATE TRIGGER services_resource_pool_limits_changed
BEFORE UPDATE OF cpu_limit, memory_mb ON services
FOR EACH ROW EXECUTE FUNCTION invalidate_service_resource_pool();

CREATE INDEX IF NOT EXISTS services_resource_pool_state_idx
  ON services (resource_pool_state)
  WHERE resource_pool_state <> 'DISABLED';

-- İki aşamalı ATTACHING penceresinde otomatik webhook/recovery build'i yeni
-- parent ayarı uygulanmadan konteyner değiştirmesin. Manuel uçlar aynı
-- durumu API katmanında reddeder.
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
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gitlab_deployment_for_webhook(TEXT, BIGINT, TEXT) TO hosting_app;

-- GitLab OAuth bağlantıları ve her dağıtıma ayrılmış salt-okunur deploy key.
CREATE TABLE IF NOT EXISTS gitlab_connections (
    user_id                  UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    gitlab_user_id           BIGINT NOT NULL,
    gitlab_username          TEXT NOT NULL,
    access_token             TEXT NOT NULL,
    refresh_token            TEXT,
    access_token_expires_at  TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE gitlab_connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gitlab_connections_self ON gitlab_connections;
CREATE POLICY gitlab_connections_self ON gitlab_connections
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON gitlab_connections TO hosting_app;

ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_provider TEXT NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_project_id BIGINT;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_deploy_key_id BIGINT;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_webhook_id BIGINT;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_webhook_secret_hash TEXT;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS coolify_private_key_uuid TEXT;

UPDATE deployments SET source_provider = 'GITHUB'
WHERE lower(COALESCE(repo_url, '')) LIKE 'https://github.com/%';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployments_source_provider_check') THEN
        ALTER TABLE deployments ADD CONSTRAINT deployments_source_provider_check
            CHECK (source_provider IN ('PUBLIC', 'GITHUB', 'GITLAB', 'CONNECTOR'));
    END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS deployments_gitlab_webhook_secret_key
    ON deployments (source_webhook_secret_hash)
    WHERE source_provider = 'GITLAB' AND source_webhook_secret_hash IS NOT NULL;

-- Webhook anonim gelir; RLS'i delmeden yalnız eşleşen Coolify hedefini döndürür.
CREATE OR REPLACE FUNCTION gitlab_deployment_for_webhook(
    p_secret_hash text,
    p_project_id bigint,
    p_branch text
)
RETURNS TABLE (deployment_id uuid, coolify_app_uuid text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.coolify_app_uuid
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.source_provider = 'GITLAB'
      AND d.source_webhook_secret_hash = p_secret_hash
      AND d.source_project_id = p_project_id
      AND d.branch = p_branch
      AND d.auto_deploy IS TRUE
      AND s.status = 'ACTIVE'
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION gitlab_deployment_for_webhook(text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gitlab_deployment_for_webhook(text, bigint, text) TO hosting_app;

COMMENT ON COLUMN gitlab_connections.access_token IS 'AES-256-GCM şifreli GitLab OAuth jetonu.';

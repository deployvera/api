-- Her DeployVera kullanıcısının kendi Gitea OAuth yetkisi.
CREATE TABLE IF NOT EXISTS gitea_connections (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    gitea_user_id BIGINT NOT NULL,
    gitea_username TEXT NOT NULL,
    access_token TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE gitea_connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gitea_connections_self ON gitea_connections;
CREATE POLICY gitea_connections_self ON gitea_connections
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON gitea_connections TO hosting_app;

ALTER TABLE deployments DROP CONSTRAINT IF EXISTS deployments_source_provider_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_source_provider_check
    CHECK (source_provider IN ('PUBLIC', 'GITHUB', 'GITLAB', 'GITEA', 'CONNECTOR'));

COMMENT ON COLUMN gitea_connections.access_token IS 'AES-256-GCM şifreli, kullanıcıya ait Gitea OAuth jetonu.';

-- 020 — Kullanıcıların GitHub App bağlantıları.
-- OAuth ve refresh jetonları uygulamada AES-256-GCM ile şifrelenir;
-- veritabanına hiçbir zaman düz metin kimlik bilgisi yazılmaz.

CREATE TABLE IF NOT EXISTS github_connections (
    user_id                  UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    github_user_id           BIGINT NOT NULL,
    github_login             TEXT NOT NULL,
    access_token             TEXT NOT NULL,
    refresh_token            TEXT,
    access_token_expires_at  TIMESTAMPTZ,
    refresh_token_expires_at TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE github_connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS github_connections_self ON github_connections;
CREATE POLICY github_connections_self ON github_connections
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON github_connections TO hosting_app;

COMMENT ON COLUMN github_connections.access_token IS 'AES-256-GCM şifreli GitHub App kullanıcı jetonu.';
COMMENT ON COLUMN github_connections.refresh_token IS 'AES-256-GCM şifreli GitHub App yenileme jetonu.';

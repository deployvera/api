-- Gitea OAuth access tokens are short-lived. Keep the encrypted refresh token
-- and expiry so DeployVera can renew OAuth connections without user action.
-- PAT connections deliberately store NULL here and remain unaffected.
ALTER TABLE gitea_connections
    ADD COLUMN IF NOT EXISTS refresh_token TEXT,
    ADD COLUMN IF NOT EXISTS access_token_expires_at TIMESTAMPTZ;

COMMENT ON COLUMN gitea_connections.refresh_token IS 'AES-256-GCM şifreli, OAuth access token yenileme jetonu; PAT bağlantılarında NULL.';
COMMENT ON COLUMN gitea_connections.access_token_expires_at IS 'OAuth access token son kullanma zamanı; PAT bağlantılarında NULL.';

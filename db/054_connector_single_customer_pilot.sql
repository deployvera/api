-- 054 — DeployVera Connector tek müşteri pilotu.
--
-- Pilot bilinçli olarak tek satır/tek repo ile sınırlıdır. Genel ürün için
-- çoklu connector, otomatik senkronizasyon ve self-service akış bu şemaya
-- eklenmeyecek; ayrı bir migration ile genişletilecektir.

CREATE TABLE IF NOT EXISTS connector_pilot (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    singleton             BOOLEAN NOT NULL DEFAULT TRUE UNIQUE CHECK (singleton),
    user_id               UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    repository_url        TEXT NOT NULL,
    branch                TEXT NOT NULL DEFAULT 'main',
    enrollment_code_hash  TEXT NOT NULL UNIQUE,
    enrollment_expires_at TIMESTAMPTZ NOT NULL,
    enrolled_at           TIMESTAMPTZ,
    signing_public_key    TEXT,
    clone_token_hash      TEXT NOT NULL UNIQUE,
    last_request_ts       BIGINT NOT NULL DEFAULT 0,
    last_sync_at          TIMESTAMPTZ,
    last_commit           TEXT,
    last_bundle_sha256    TEXT,
    revoked_at            TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (char_length(repository_url) BETWEEN 1 AND 1000),
    CHECK (char_length(branch) BETWEEN 1 AND 100)
);

CREATE TABLE IF NOT EXISTS connector_pilot_audit (
    id            BIGSERIAL PRIMARY KEY,
    connector_id  UUID REFERENCES connector_pilot(id) ON DELETE SET NULL,
    event          TEXT NOT NULL,
    detail         JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip             TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS connector_pilot_audit_connector_created_idx
    ON connector_pilot_audit (connector_id, created_at DESC);

-- Connector HTTP uçları kullanıcı oturumu taşımaz. Erişim; tek kullanımlık
-- kayıt kodu, Ed25519 imza veya uzun rastgele clone token ile uygulama
-- katmanında doğrulanır. Tablolar doğrudan istemciye açılmaz.
GRANT SELECT, INSERT, UPDATE, DELETE ON connector_pilot TO hosting_app;
GRANT SELECT, INSERT ON connector_pilot_audit TO hosting_app;
GRANT USAGE, SELECT ON SEQUENCE connector_pilot_audit_id_seq TO hosting_app;

COMMENT ON TABLE connector_pilot IS
  'Tek müşteri/tek repo Connector pilotu; self-service değildir.';
COMMENT ON COLUMN connector_pilot.signing_public_key IS
  'Connector tarafından üretilen Ed25519 SPKI PEM açık anahtarı.';

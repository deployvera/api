-- 053 — Müşterinin kendi oluşturabildiği yönetilen PostgreSQL / MongoDB.
--
-- Bu kaynaklar `deployments` tablosunda tutulmaz. Dolayısıyla uygulama
-- dağıtım kotasını tüketmezler; kötüye kullanımı önlemek için ayrı bir
-- veritabanı kotası API katmanında uygulanır.

CREATE TABLE IF NOT EXISTS managed_databases (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service_id      UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    engine          TEXT NOT NULL,
    database_name   TEXT NOT NULL,
    username        TEXT NOT NULL,
    password_encrypted TEXT NOT NULL,
    coolify_uuid    TEXT UNIQUE,
    status          TEXT NOT NULL DEFAULT 'PROVISIONING',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT managed_databases_engine_check
      CHECK (engine IN ('POSTGRESQL', 'MONGODB')),
    CONSTRAINT managed_databases_status_check
      CHECK (status IN ('PROVISIONING', 'RUNNING', 'STOPPED', 'FAILED')),
    CONSTRAINT managed_databases_name_check
      CHECK (char_length(name) BETWEEN 1 AND 48),
    CONSTRAINT managed_databases_database_name_check
      CHECK (database_name ~ '^[a-z][a-z0-9_]{0,47}$')
);

CREATE INDEX IF NOT EXISTS managed_databases_user_id_idx
  ON managed_databases (user_id);
CREATE INDEX IF NOT EXISTS managed_databases_service_id_idx
  ON managed_databases (service_id);
CREATE UNIQUE INDEX IF NOT EXISTS managed_databases_service_name_unique
  ON managed_databases (service_id, lower(name));

ALTER TABLE managed_databases ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON managed_databases TO hosting_app;

DROP POLICY IF EXISTS managed_databases_self ON managed_databases;
CREATE POLICY managed_databases_self ON managed_databases
  FOR ALL TO hosting_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

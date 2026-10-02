-- Coolify, GitHub App kaynağını public/Gitea kaynağına yerinde çeviremez.
-- Geçişte aday uygulama ayrı tutulur; trafik yalnız aday çalıştıktan sonra aktarılır.
CREATE TABLE IF NOT EXISTS deployment_source_migrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deployment_id UUID NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  candidate_app_uuid TEXT NOT NULL UNIQUE,
  source_repo_url TEXT NOT NULL,
  source_branch TEXT NOT NULL,
  source_domains TEXT[] NOT NULL,
  candidate_domains TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  status TEXT NOT NULL DEFAULT 'BUILDING',
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK (status IN ('BUILDING', 'READY', 'CUTTING_OVER', 'COMPLETED', 'FAILED', 'CANCELLED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS deployment_source_migrations_open_key
  ON deployment_source_migrations (deployment_id)
  WHERE status IN ('BUILDING', 'READY', 'CUTTING_OVER');

GRANT SELECT, INSERT, UPDATE, DELETE ON deployment_source_migrations TO hosting_app;
ALTER TABLE deployment_source_migrations ENABLE ROW LEVEL SECURITY;
CREATE POLICY deployment_source_migrations_self ON deployment_source_migrations
  FOR ALL TO hosting_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

CREATE TABLE IF NOT EXISTS deployment_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id UUID NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('IMPORT', 'DEPLOY', 'START', 'STOP', 'RESTART')),
    status TEXT NOT NULL CHECK (status IN ('QUEUED', 'FINISHED', 'FAILED')),
    detail TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS deployment_events_owner_idx
    ON deployment_events (user_id, deployment_id, created_at DESC);

ALTER TABLE deployment_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deployment_events_self ON deployment_events;
CREATE POLICY deployment_events_self ON deployment_events
    USING (user_id = current_setting('app.user_id', true)::uuid)
    WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);

REVOKE ALL ON deployment_events FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON deployment_events TO hosting_app;

INSERT INTO deployment_events (deployment_id, user_id, action, status, detail, created_at, finished_at)
SELECT d.id, d.user_id, 'IMPORT', 'FINISHED', 'Mevcut Coolify servisi DeployVera paneline aktarıldı.', d.updated_at, d.updated_at
FROM deployments d
WHERE d.coolify_resource_kind = 'SERVICE'
  AND NOT EXISTS (SELECT 1 FROM deployment_events e WHERE e.deployment_id = d.id);

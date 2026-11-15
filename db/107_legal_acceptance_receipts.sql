CREATE TABLE IF NOT EXISTS legal_acceptances (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 service_id uuid REFERENCES services(id) ON DELETE SET NULL,
 context text NOT NULL CHECK (context IN ('REGISTER','SERVICE_FREE','SERVICE_PAID')),
 policy_version text NOT NULL,
 documents jsonb NOT NULL CHECK (jsonb_typeof(documents)='array'),
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 accepted_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS legal_registration_acceptance_once
 ON legal_acceptances(user_id,context,policy_version) WHERE context='REGISTER' AND service_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS legal_service_acceptance_once
 ON legal_acceptances(user_id,service_id,context,policy_version) WHERE service_id IS NOT NULL;
ALTER TABLE legal_acceptances ENABLE ROW LEVEL SECURITY;
CREATE POLICY legal_acceptances_own ON legal_acceptances
 USING(user_id=NULLIF(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK(user_id=NULLIF(current_setting('app.user_id',true),'')::uuid);
REVOKE ALL ON legal_acceptances FROM PUBLIC;
GRANT SELECT,INSERT ON legal_acceptances TO hosting_app;

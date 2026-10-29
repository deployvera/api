CREATE TABLE product_measurement_consents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 choice text NOT NULL CHECK(choice IN ('accepted','necessary','rejected')),
 policy_version text NOT NULL,
 policy_sha256 text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX product_measurement_consent_latest ON product_measurement_consents(user_id,recorded_at DESC);
ALTER TABLE product_measurement_consents ENABLE ROW LEVEL SECURITY;
CREATE POLICY product_measurement_consent_own ON product_measurement_consents
 USING(user_id=NULLIF(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK(user_id=NULLIF(current_setting('app.user_id',true),'')::uuid);
REVOKE ALL ON product_measurement_consents FROM PUBLIC;
GRANT SELECT,INSERT ON product_measurement_consents TO hosting_app;

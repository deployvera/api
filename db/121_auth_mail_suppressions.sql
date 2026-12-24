-- Hash-only denylist for complaint/hard-bounce recipients. Operator-managed;
-- the application can check a recipient but cannot unblock it.
CREATE TABLE IF NOT EXISTS auth_mail_suppressions (
  email_hash text PRIMARY KEY CHECK (email_hash ~ '^[a-f0-9]{64}$'),
  reason text NOT NULL CHECK (reason IN ('COMPLAINT','HARD_BOUNCE')),
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON auth_mail_suppressions FROM PUBLIC;
GRANT SELECT ON auth_mail_suppressions TO hosting_app;

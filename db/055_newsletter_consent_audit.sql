-- Keep evidence of where and when an optional promotional e-mail consent was
-- given. Existing subscriptions came from the public footer form.
ALTER TABLE newsletter_subscribers
  ADD COLUMN IF NOT EXISTS consent_source TEXT;

ALTER TABLE newsletter_subscribers
  ADD COLUMN IF NOT EXISTS consented_at TIMESTAMPTZ;

UPDATE newsletter_subscribers
SET consent_source = 'FOOTER'
WHERE consent_source IS NULL;

UPDATE newsletter_subscribers
SET consented_at = created_at
WHERE consented_at IS NULL;

ALTER TABLE newsletter_subscribers
  ALTER COLUMN consent_source SET DEFAULT 'FOOTER',
  ALTER COLUMN consent_source SET NOT NULL,
  ALTER COLUMN consented_at SET DEFAULT NOW(),
  ALTER COLUMN consented_at SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'newsletter_subscribers_consent_source_check'
      AND conrelid = 'newsletter_subscribers'::regclass
  ) THEN
    ALTER TABLE newsletter_subscribers
      ADD CONSTRAINT newsletter_subscribers_consent_source_check
      CHECK (consent_source IN ('FOOTER', 'REGISTRATION', 'SETTINGS'));
  END IF;
END
$$;

GRANT SELECT, INSERT, UPDATE ON newsletter_subscribers TO hosting_app;

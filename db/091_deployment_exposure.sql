BEGIN;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS exposure text NOT NULL DEFAULT 'PUBLIC';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployments_exposure_check') THEN
    ALTER TABLE deployments ADD CONSTRAINT deployments_exposure_check CHECK (exposure IN ('PUBLIC', 'PRIVATE'));
  END IF;
END $$;
COMMIT;

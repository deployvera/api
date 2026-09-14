-- Server-only provenance; build reads must first verify deployment ownership.
CREATE TABLE IF NOT EXISTS build_trigger_sources (
    application_uuid TEXT NOT NULL,
    build_uuid TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('PUSH', 'MANUAL')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (application_uuid, build_uuid)
);
REVOKE ALL ON build_trigger_sources FROM PUBLIC;
GRANT SELECT, INSERT ON build_trigger_sources TO hosting_app;

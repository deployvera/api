-- A running old container may outlive the ownership update while Coolify queues
-- its replacement. Only this exact source pool is permitted, for a bounded time.
ALTER TABLE deployments
    ADD COLUMN IF NOT EXISTS resource_move_source_service_id UUID REFERENCES services(id),
    ADD COLUMN IF NOT EXISTS resource_move_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS resource_move_verified_at TIMESTAMPTZ;
ALTER TABLE deployments ADD CONSTRAINT deployment_resource_move_complete CHECK (
    (resource_move_source_service_id IS NULL AND resource_move_expires_at IS NULL) OR
    (resource_move_source_service_id IS NOT NULL AND resource_move_expires_at IS NOT NULL)
);
ALTER TABLE deployments
    ADD COLUMN IF NOT EXISTS resource_move_job_uuid TEXT,
    ADD COLUMN IF NOT EXISTS resource_move_source_environment_uuid TEXT,
    ADD COLUMN IF NOT EXISTS resource_move_requires_host_proof BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS resource_move_rolling_back BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION deployment_resource_move_busy(p_service_ids UUID[], p_except UUID DEFAULT NULL)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = public, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM deployments d
        WHERE d.resource_move_source_service_id IS NOT NULL
          AND (d.service_id = ANY(p_service_ids) OR d.resource_move_source_service_id = ANY(p_service_ids))
          AND (p_except IS NULL OR d.id <> p_except)
    );
$$;
REVOKE ALL ON FUNCTION deployment_resource_move_busy(UUID[], UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_resource_move_busy(UUID[], UUID) TO hosting_app;

CREATE OR REPLACE FUNCTION monitored_deployment_owners()
RETURNS TABLE (user_id UUID)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT DISTINCT d.user_id FROM deployments d
    WHERE d.status IN ('QUEUED', 'BUILDING', 'STARTING', 'LIVE', 'FAILED')
       OR d.resource_move_source_service_id IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION monitored_deployment_owners() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION monitored_deployment_owners() TO hosting_app;

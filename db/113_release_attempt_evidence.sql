-- Attempt outcome and running application state have different meanings.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS latest_build jsonb;

CREATE OR REPLACE FUNCTION admin_deployment_release_evidence(p_ids uuid[])
RETURNS TABLE(id uuid, latest_build jsonb)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT d.id, d.latest_build FROM deployments d WHERE d.id = ANY(p_ids);
$$;
REVOKE ALL ON FUNCTION admin_deployment_release_evidence(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_deployment_release_evidence(uuid[]) TO hosting_app;

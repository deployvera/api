-- Persist exact provider/environment identifiers only; never credentials.
-- The existing deployment owner/shared-service policies govern this column.
ALTER TABLE deployments ADD COLUMN resource_move_dependencies jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE deployments ADD CONSTRAINT resource_move_dependencies_array CHECK(jsonb_typeof(resource_move_dependencies)='array');

-- Connection secrets and project ownership stay unchanged. Only already
-- registered dependencies follow the parent service, including rollback.
CREATE FUNCTION sync_moved_deployment_connections() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.service_id IS DISTINCT FROM OLD.service_id THEN
  UPDATE database_connections c SET service_id=NEW.service_id,updated_at=NOW()
  WHERE c.deployment_id=NEW.id AND c.user_id=NEW.user_id AND EXISTS(
   SELECT 1 FROM deployment_managed_resources r WHERE r.deployment_id=NEW.id
    AND r.user_id=NEW.user_id AND r.coolify_resource_uuid=c.coolify_resource_uuid
    AND r.coolify_resource_kind='DATABASE'
  );
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION sync_moved_deployment_connections() FROM PUBLIC;
CREATE TRIGGER sync_moved_deployment_connections AFTER UPDATE OF service_id ON deployments
FOR EACH ROW EXECUTE FUNCTION sync_moved_deployment_connections();

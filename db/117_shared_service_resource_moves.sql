-- Service ownership and project/source ownership remain distinct. A project
-- may enter a shared service only while its original owner also has access.
CREATE OR REPLACE FUNCTION service_collaborator_allowed(target_service uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM users u WHERE u.id=app_current_user_id() AND u.status='ACTIVE') AND (
  EXISTS(SELECT 1 FROM services s WHERE s.id=target_service AND s.user_id=app_current_user_id()) OR
  EXISTS(SELECT 1 FROM service_collaborators c WHERE c.service_id=target_service AND c.user_id=app_current_user_id())
 );
$$;
CREATE POLICY deployments_service_manager_update ON deployments FOR UPDATE TO hosting_app
 USING(service_collaborator_allowed(service_id)) WITH CHECK(service_collaborator_allowed(service_id));
CREATE POLICY deployment_capacity_shared_read ON deployment_capacity_reservations FOR SELECT TO hosting_app USING(service_collaborator_allowed(service_id));
CREATE POLICY deployment_capacity_shared_consume ON deployment_capacity_reservations FOR DELETE TO hosting_app USING(service_collaborator_allowed(service_id));
CREATE POLICY deployment_events_service_read ON deployment_events FOR SELECT TO hosting_app
 USING(EXISTS(SELECT 1 FROM deployments d WHERE d.id=deployment_id AND service_collaborator_allowed(d.service_id)));
CREATE POLICY deployment_dependencies_service_read ON deployment_managed_resources FOR SELECT TO hosting_app
 USING(EXISTS(SELECT 1 FROM deployments d WHERE d.id=deployment_id AND service_collaborator_allowed(d.service_id)));
CREATE FUNCTION shared_deployment_identity_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN RAISE EXCEPTION 'DEPLOYMENT_OWNER_CHANGE_UNSUPPORTED' USING ERRCODE='42501'; END IF;
 IF NEW.service_id IS DISTINCT FROM OLD.service_id AND NOT EXISTS(
  SELECT 1 FROM services s WHERE s.id=NEW.service_id AND (s.user_id=NEW.user_id OR EXISTS(
   SELECT 1 FROM service_collaborators c WHERE c.service_id=s.id AND c.user_id=NEW.user_id
  ))
 ) THEN RAISE EXCEPTION 'TARGET_SERVICE_SHARING_REQUIRED' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER shared_deployment_identity_guard BEFORE UPDATE OF user_id,service_id ON deployments FOR EACH ROW EXECUTE FUNCTION shared_deployment_identity_guard();
CREATE FUNCTION service_collaborator_revoke_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM services WHERE id=OLD.service_id) AND EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id) AND EXISTS(SELECT 1 FROM deployments WHERE service_id=OLD.service_id AND user_id=OLD.user_id) THEN
  RAISE EXCEPTION 'SERVICE_MEMBER_OWNS_PROJECTS' USING ERRCODE='42501';
 END IF;
 RETURN OLD;
END $$;
CREATE TRIGGER service_collaborator_revoke_guard BEFORE DELETE ON service_collaborators FOR EACH ROW EXECUTE FUNCTION service_collaborator_revoke_guard();

-- Retain the existing insert invariant. Only an existing project can keep its
-- source owner while joining a service explicitly shared with that owner.
CREATE OR REPLACE FUNCTION deployments_owner_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE owner uuid;
BEGIN
 SELECT s.user_id INTO owner FROM services s WHERE s.id=NEW.service_id;
 IF owner IS NULL THEN RAISE EXCEPTION 'SERVICE_NOT_FOUND' USING ERRCODE='42501'; END IF;
 IF NEW.user_id IS DISTINCT FROM owner THEN
  IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'DEPLOYMENT_OWNER_MISMATCH' USING ERRCODE='42501'; END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NOT EXISTS(
   SELECT 1 FROM service_collaborators c WHERE c.service_id=NEW.service_id AND c.user_id=NEW.user_id
  ) THEN RAISE EXCEPTION 'TARGET_SERVICE_SHARING_REQUIRED' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN NEW;
END $$;

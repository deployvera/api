-- Explicit service collaboration; ownership, billing and personal projects stay intact.
CREATE TABLE service_collaborators (
 service_id uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 granted_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(service_id,user_id)
);
ALTER TABLE service_collaborators ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON service_collaborators TO hosting_app;
CREATE POLICY service_collaborators_self ON service_collaborators FOR SELECT TO hosting_app USING(user_id=app_current_user_id());
CREATE TABLE service_collaboration_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 service_id uuid NOT NULL REFERENCES services(id), actor_user_id uuid NOT NULL REFERENCES users(id),
 owner_user_id uuid NOT NULL REFERENCES users(id), resource_type text NOT NULL,resource_id uuid NOT NULL,
 method text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE service_collaboration_audit ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION service_collaborator_allowed(target_service uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM service_collaborators c JOIN users u ON u.id=c.user_id WHERE c.service_id=target_service AND c.user_id=app_current_user_id() AND u.status='ACTIVE');
$$;
REVOKE ALL ON FUNCTION service_collaborator_allowed(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION service_collaborator_allowed(uuid) TO hosting_app;
-- Shared list reads only. Mutations retain owner-context domain guards after
-- shared_resource_owner has authorized this specific resource for the real actor.
CREATE POLICY services_shared_read ON services FOR SELECT TO hosting_app USING(service_collaborator_allowed(id));
CREATE POLICY deployments_shared_read ON deployments FOR SELECT TO hosting_app USING(service_collaborator_allowed(service_id));
CREATE POLICY managed_databases_shared_read ON managed_databases FOR SELECT TO hosting_app USING(service_collaborator_allowed(service_id));
CREATE POLICY database_connections_shared_read ON database_connections FOR SELECT TO hosting_app USING(service_collaborator_allowed(service_id));
CREATE POLICY invoices_shared_read ON invoices FOR SELECT TO hosting_app USING(service_collaborator_allowed(service_id));
CREATE FUNCTION shared_resource_owner(kind text, resource uuid, request_method text DEFAULT 'GET') RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE actor uuid:=app_current_user_id(); service uuid; owner uuid;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM users WHERE id=actor AND status='ACTIVE') THEN RETURN NULL; END IF;
 CASE kind
  WHEN 'services' THEN SELECT s.id,s.user_id INTO service,owner FROM services s WHERE s.id=resource;
  WHEN 'deployments' THEN SELECT d.service_id,d.user_id INTO service,owner FROM deployments d WHERE d.id=resource;
  WHEN 'managed-databases' THEN SELECT d.service_id,d.user_id INTO service,owner FROM managed_databases d WHERE d.id=resource;
  WHEN 'database-connections' THEN SELECT d.service_id,d.user_id INTO service,owner FROM database_connections d WHERE d.id=resource;
  WHEN 'invoices' THEN SELECT i.service_id,i.user_id INTO service,owner FROM invoices i WHERE i.id=resource;
  ELSE RETURN NULL;
 END CASE;
 IF owner IS NULL OR (owner<>actor AND NOT service_collaborator_allowed(service)) THEN RETURN NULL; END IF;
 IF owner<>actor AND request_method NOT IN ('GET','HEAD','OPTIONS') THEN
  INSERT INTO service_collaboration_audit(service_id,actor_user_id,owner_user_id,resource_type,resource_id,method) VALUES(service,actor,owner,kind,resource,left(request_method,12));
 END IF;
 RETURN owner;
END $$;
REVOKE ALL ON FUNCTION shared_resource_owner(text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_resource_owner(text,uuid,text) TO hosting_app;

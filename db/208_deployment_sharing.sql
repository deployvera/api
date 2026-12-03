-- Proje (dağıtım) düzeyinde rol tabanlı paylaşım.
-- Sahiplik, faturalama, kota ve hizmet üyeliği değişmez. Paylaşılan kişi yalnız o projeye,
-- rolünün izin verdiği uç noktalardan erişir (rol denetimi: src/lib/deployment-share-policy.js).
-- hosting_app tabloya doğrudan yazamaz; yazma yalnız sahibin çağırabildiği SECURITY DEFINER işlevlerle.
CREATE TABLE IF NOT EXISTS deployment_collaborators (
 deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 role text NOT NULL CHECK (role IN ('VIEWER','DEVELOPER','MANAGER')),
 granted_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (deployment_id,user_id)
);
CREATE INDEX IF NOT EXISTS deployment_collaborators_user_idx ON deployment_collaborators(user_id);
ALTER TABLE deployment_collaborators ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON deployment_collaborators TO hosting_app;
DROP POLICY IF EXISTS deployment_collaborators_self ON deployment_collaborators;
CREATE POLICY deployment_collaborators_self ON deployment_collaborators FOR SELECT TO hosting_app USING (user_id=app_current_user_id());

-- Etkin kullanıcının bu projedeki rolü; paylaşım yoksa NULL.
CREATE OR REPLACE FUNCTION deployment_share_role(target uuid) RETURNS text
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT c.role FROM deployment_collaborators c JOIN users u ON u.id=c.user_id
 WHERE c.deployment_id=target AND c.user_id=app_current_user_id() AND u.status='ACTIVE';
$$;
REVOKE ALL ON FUNCTION deployment_share_role(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_share_role(uuid) TO hosting_app;

-- Proje paylaşımı için sahip + rol çözümü. Sahip ya da hizmet ortağı için bu işlev çağrılmaz
-- (shared_resource_owner önce dener). Yazma isteklerini gerçek aktörle denetim kaydına yazar.
CREATE OR REPLACE FUNCTION deployment_share_access(target uuid, request_method text DEFAULT 'GET')
RETURNS TABLE(owner uuid, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE actor uuid:=app_current_user_id(); found_role text; found_owner uuid; found_service uuid;
BEGIN
 IF actor IS NULL THEN RETURN; END IF;
 found_role:=deployment_share_role(target);
 IF found_role IS NULL THEN RETURN; END IF;
 SELECT d.user_id,d.service_id INTO found_owner,found_service FROM deployments d WHERE d.id=target;
 IF found_owner IS NULL OR found_owner=actor THEN RETURN; END IF;
 IF request_method NOT IN ('GET','HEAD','OPTIONS') THEN
  INSERT INTO service_collaboration_audit(service_id,actor_user_id,owner_user_id,resource_type,resource_id,method)
  VALUES(found_service,actor,found_owner,'deployments',target,left(request_method,12));
 END IF;
 owner:=found_owner; role:=found_role; RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION deployment_share_access(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_share_access(uuid,text) TO hosting_app;

-- Benimle paylaşılan projeler: yalnız gösterim için en az alan.
CREATE OR REPLACE FUNCTION deployment_shares_for_me()
RETURNS TABLE(id uuid, name text, status text, domain text, role text, owner_email text, shared_at timestamptz)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT d.id,d.name::text,d.status::text,COALESCE(d.custom_domain,d.domain)::text,c.role,o.email::text,c.created_at
 FROM deployment_collaborators c
 JOIN users me ON me.id=c.user_id AND me.status='ACTIVE'
 JOIN deployments d ON d.id=c.deployment_id
 JOIN users o ON o.id=d.user_id
 WHERE c.user_id=app_current_user_id() AND d.user_id<>c.user_id
 ORDER BY c.created_at DESC;
$$;
REVOKE ALL ON FUNCTION deployment_shares_for_me() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_shares_for_me() TO hosting_app;

-- Sahibin projesindeki paylaşımlar. Sahip değilse boş döner.
CREATE OR REPLACE FUNCTION deployment_share_list(target uuid)
RETURNS TABLE(user_id uuid, email text, name text, role text, created_at timestamptz, updated_at timestamptz)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT u.id,u.email::text,NULLIF(btrim(concat_ws(' ',u.name,u.surname)),''),c.role,c.created_at,c.updated_at
 FROM deployment_collaborators c
 JOIN deployments d ON d.id=c.deployment_id AND d.user_id=app_current_user_id()
 JOIN users u ON u.id=c.user_id
 WHERE c.deployment_id=target
 ORDER BY c.created_at;
$$;
REVOKE ALL ON FUNCTION deployment_share_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_share_list(uuid) TO hosting_app;

-- Paylaşım ekle/güncelle. Sonuç kodu: OK | NOT_OWNER | USER_NOT_FOUND | SELF | INVALID_ROLE | LIMIT.
CREATE OR REPLACE FUNCTION deployment_share_grant(target uuid, target_email text, target_role text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE actor uuid:=app_current_user_id(); member uuid;
BEGIN
 IF target_role NOT IN ('VIEWER','DEVELOPER','MANAGER') THEN RETURN 'INVALID_ROLE'; END IF;
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM users WHERE id=actor AND status='ACTIVE')
    OR NOT EXISTS(SELECT 1 FROM deployments WHERE id=target AND user_id=actor) THEN RETURN 'NOT_OWNER'; END IF;
 SELECT id INTO member FROM users WHERE lower(email)=lower(btrim(target_email)) AND status='ACTIVE' LIMIT 1;
 IF member IS NULL THEN RETURN 'USER_NOT_FOUND'; END IF;
 IF member=actor THEN RETURN 'SELF'; END IF;
 IF NOT EXISTS(SELECT 1 FROM deployment_collaborators WHERE deployment_id=target AND user_id=member)
    AND (SELECT count(*) FROM deployment_collaborators WHERE deployment_id=target)>=20 THEN RETURN 'LIMIT'; END IF;
 INSERT INTO deployment_collaborators(deployment_id,user_id,role,granted_by) VALUES(target,member,target_role,actor)
 ON CONFLICT (deployment_id,user_id) DO UPDATE SET role=EXCLUDED.role,granted_by=EXCLUDED.granted_by,updated_at=now();
 RETURN 'OK';
END $$;
REVOKE ALL ON FUNCTION deployment_share_grant(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_share_grant(uuid,text,text) TO hosting_app;

-- Paylaşımı kaldır: sahip herkesi, paylaşılan kişi yalnız kendini kaldırabilir.
CREATE OR REPLACE FUNCTION deployment_share_revoke(target uuid, member uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE actor uuid:=app_current_user_id(); removed int;
BEGIN
 IF actor IS NULL THEN RETURN false; END IF;
 IF member<>actor AND NOT EXISTS(SELECT 1 FROM deployments WHERE id=target AND user_id=actor) THEN RETURN false; END IF;
 DELETE FROM deployment_collaborators WHERE deployment_id=target AND user_id=member;
 GET DIAGNOSTICS removed=ROW_COUNT;
 RETURN removed>0;
END $$;
REVOKE ALL ON FUNCTION deployment_share_revoke(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_share_revoke(uuid,uuid) TO hosting_app;

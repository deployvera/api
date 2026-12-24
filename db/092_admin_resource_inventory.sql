CREATE OR REPLACE FUNCTION admin_resource_inventory(p_admin uuid)
RETURNS TABLE(resource_id uuid, resource_kind text, service_id uuid, user_id uuid, name text,
 provider_uuid text, provider_aliases text[], service_label text, user_email text,
 memory_limit_mb integer, cpu_limit numeric, status text, is_trial boolean, is_complimentary boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id=p_admin AND u.role='admin' AND u.status='ACTIVE') THEN
  RAISE EXCEPTION 'active administrator required' USING ERRCODE='42501';
 END IF;
 RETURN QUERY
 SELECT d.id,coalesce(d.coolify_resource_kind,'APPLICATION')::text,d.service_id,d.user_id,d.name::text,
 d.coolify_app_uuid::text,ARRAY(SELECT DISTINCT x FROM unnest(ARRAY[d.coolify_app_uuid] || ARRAY(SELECT m.candidate_app_uuid FROM deployment_source_migrations m WHERE m.deployment_id=d.id)) x WHERE x IS NOT NULL),
 s.label::text,u.email::text,s.memory_mb,s.cpu_limit,d.status::text,s.is_trial,(s.is_complimentary_grant OR s.unit_price=0)
 FROM deployments d JOIN services s ON s.id=d.service_id JOIN users u ON u.id=d.user_id
 WHERE d.coolify_app_uuid IS NOT NULL
 UNION ALL
 SELECT md.id,md.engine::text,md.service_id,md.user_id,md.name::text,md.coolify_uuid::text,ARRAY[md.coolify_uuid],
 s.label::text,u.email::text,s.memory_mb,s.cpu_limit,md.status::text,s.is_trial,(s.is_complimentary_grant OR s.unit_price=0)
 FROM managed_databases md JOIN services s ON s.id=md.service_id JOIN users u ON u.id=md.user_id
 WHERE md.coolify_uuid IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION admin_resource_inventory(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_resource_inventory(uuid) TO hosting_app;

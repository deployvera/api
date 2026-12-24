-- Yönetici envanteri yalnız kaynak metadatası döndürür; bağlantı sırları yoktur.
CREATE OR REPLACE FUNCTION admin_database_inventory()
RETURNS TABLE (
  id uuid, user_id uuid, user_email text, name text, engine text, source text,
  service_id uuid, service_label text, service_status text,
  deployment_id uuid, deployment_name text, status text, created_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT md.id, md.user_id, u.email::text, md.name, md.engine, 'MANAGED'::text,
    md.service_id, s.label::text, s.status::text, NULL::uuid, NULL::text,
    md.status, md.created_at
  FROM managed_databases md
  JOIN users u ON u.id = md.user_id
  JOIN services s ON s.id = md.service_id

  UNION ALL

  SELECT r.id, r.user_id, u.email::text, r.label, r.role, 'DEPLOYMENT'::text,
    d.service_id, s.label::text, s.status::text, d.id, d.name, 'UNKNOWN'::text, r.created_at
  FROM deployment_managed_resources r
  JOIN deployments d ON d.id = r.deployment_id
  JOIN services s ON s.id = d.service_id
  JOIN users u ON u.id = r.user_id
  WHERE r.coolify_resource_kind = 'DATABASE'
    AND NOT EXISTS (SELECT 1 FROM managed_databases md WHERE md.coolify_uuid = r.coolify_resource_uuid)

  UNION ALL

  SELECT c.id, c.user_id, u.email::text, COALESCE(c.label, c.database_name),
    CASE c.engine WHEN 'pgsql' THEN 'POSTGRESQL' WHEN 'mysql' THEN 'MYSQL' ELSE upper(c.engine) END,
    'CONNECTION'::text, c.service_id, s.label::text, s.status::text,
    c.deployment_id, d.name, 'UNKNOWN'::text, c.created_at
  FROM database_connections c
  JOIN users u ON u.id = c.user_id
  LEFT JOIN services s ON s.id = c.service_id
  LEFT JOIN deployments d ON d.id = c.deployment_id
  WHERE NOT EXISTS (SELECT 1 FROM managed_databases md WHERE md.coolify_uuid = c.coolify_resource_uuid)
    AND NOT EXISTS (SELECT 1 FROM deployment_managed_resources r WHERE r.coolify_resource_uuid = c.coolify_resource_uuid)
  ORDER BY created_at DESC;
$$;

REVOKE ALL ON FUNCTION admin_database_inventory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_database_inventory() TO hosting_app;

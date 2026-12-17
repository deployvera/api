
CREATE OR REPLACE FUNCTION customer_resource_samples(p_user uuid, p_hours integer, p_bucket_minutes integer)
RETURNS TABLE(bucket_at timestamptz, host_cpus integer, container_name text, cpu_percent numeric, memory_mb numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF p_user IS NULL OR app_current_user_id() IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'user context required' USING ERRCODE = '42501';
  END IF;
  IF p_hours IS NULL OR p_hours NOT BETWEEN 1 AND 720 OR p_bucket_minutes IS NULL OR p_bucket_minutes NOT BETWEEN 1 AND 1440 THEN
    RAISE EXCEPTION 'invalid window' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH shared AS (
    SELECT c.service_id FROM service_collaborators c WHERE c.user_id = p_user
  ),
  ids AS (
    SELECT t.x AS rid FROM (
      SELECT d.coolify_app_uuid::text AS x FROM deployments d
        WHERE d.coolify_app_uuid IS NOT NULL AND (d.user_id = p_user OR d.service_id IN (SELECT service_id FROM shared))
      UNION
      SELECT m.candidate_app_uuid::text FROM deployment_source_migrations m JOIN deployments d ON d.id = m.deployment_id
        WHERE m.candidate_app_uuid IS NOT NULL AND m.user_id = p_user AND (d.user_id = p_user OR d.service_id IN (SELECT service_id FROM shared))
      UNION
      SELECT md.coolify_uuid::text FROM managed_databases md
        WHERE md.coolify_uuid IS NOT NULL AND (md.user_id = p_user OR md.service_id IN (SELECT service_id FROM shared))
    ) t WHERE t.x ~ '^[A-Za-z0-9_-]{6,100}$'
  ),
  samples AS (
    SELECT to_timestamp(floor(extract(epoch FROM s.sampled_at) / (p_bucket_minutes * 60)) * (p_bucket_minutes * 60)) AS b,
           s.host AS h, s.containers AS c
    FROM sentinel_metric_samples s
    WHERE s.sampled_at >= now() - make_interval(hours => p_hours)
  ),
  raw AS MATERIALIZED (
    SELECT sm.b, e.key AS nm, (e.value ->> 0)::numeric AS cpu, (e.value ->> 1)::numeric AS mem
    FROM samples sm CROSS JOIN LATERAL jsonb_each(sm.c) e
  ),
  matched AS (
    SELECT n.nm FROM (SELECT DISTINCT r.nm FROM raw r) n
    WHERE EXISTS (
      SELECT 1 FROM ids WHERE n.nm = ids.rid OR starts_with(n.nm, ids.rid || '-')
        OR right(n.nm, length(ids.rid) + 1) = '-' || ids.rid OR position('-' || ids.rid || '-' IN n.nm) > 0)
  ),
  agg AS (
    SELECT r.b AS ab, r.nm, avg(r.cpu) AS cpu, avg(r.mem) AS mem
    FROM raw r JOIN matched m ON m.nm = r.nm GROUP BY r.b, r.nm
  ),
  buckets AS (SELECT sm.b, max((sm.h ->> 'cpus')::integer) AS cpus FROM samples sm GROUP BY sm.b)
  SELECT bk.b, bk.cpus, agg.nm, round(agg.cpu, 2), round(agg.mem, 1)
  FROM buckets bk LEFT JOIN agg ON agg.ab = bk.b
  ORDER BY 1, 3;
END $$;
REVOKE ALL ON FUNCTION customer_resource_samples(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_resource_samples(uuid, integer, integer) TO hosting_app;

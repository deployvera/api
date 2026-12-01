-- 207 — Coolify Sentinel metrikleri (Beszel yerine): dakikalık konteyner/host CPU-RAM örnekleri.
-- Host'taki deployvera-server-load-sampler (systemd timer) her çalışmada Sentinel'in 60 sn çözünürlüklü
-- geçmişini `docker exec coolify-sentinel` ile okuyup bu tabloya yazar (bkz. docs/ops/SENTINEL_METRICS.md).
-- API Sentinel'e ulaşamaz; yalnız bu tabloyu aşağıdaki SECURITY DEFINER fonksiyonlarla okur.
-- Saklama: 30 gün (sampler siler); 3 günden eskiler 10 dakikada bire seyreltilir.
-- Geri almak: DROP FUNCTION customer_resource_samples(uuid,integer,integer);
--             DROP FUNCTION sentinel_admin_samples(uuid,integer,integer);
--             DROP FUNCTION sentinel_container_samples(text,timestamptz,timestamptz);
--             DROP TABLE sentinel_metric_samples;

CREATE TABLE IF NOT EXISTS sentinel_metric_samples (
    -- Dakikaya yuvarlanmış örnek zamanı (UTC).
    sampled_at  timestamptz PRIMARY KEY,
    -- {"cpu": <host % 0-100>, "mem_used_mb": n, "mem_total_mb": n, "cpus": n, "swap_used_mb": n?, "load": [1,5,15]?}
    host        jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- {"<konteyner adı>": [<cpu % (tüm makineye göre, 0-100)>, <bellek MB>], ...}
    containers  jsonb NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE sentinel_metric_samples ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sentinel_metric_samples FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app') THEN
    EXECUTE 'REVOKE ALL ON sentinel_metric_samples FROM hosting_app';
  END IF;
END $$;

-- Müşteri: yalnız kendi (ya da paylaşılan hizmetlerinin) kaynaklarına ait konteynerler, sunucu tarafında kovalanmış.
-- Her kova en az bir satır döner (konteyner boş olabilir); böylece "veri var ama kaynak yok" ile "veri yok" ayrılır.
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
  pairs AS (
    SELECT sm.b, e.key AS nm, (e.value ->> 0)::numeric AS cpu, (e.value ->> 1)::numeric AS mem
    FROM samples sm CROSS JOIN LATERAL jsonb_each(sm.c) e
    WHERE EXISTS (
      SELECT 1 FROM ids WHERE e.key = ids.rid OR starts_with(e.key, ids.rid || '-')
        OR right(e.key, length(ids.rid) + 1) = '-' || ids.rid OR position('-' || ids.rid || '-' IN e.key) > 0)
  ),
  agg AS (SELECT p.b AS ab, p.nm, avg(p.cpu) AS cpu, avg(p.mem) AS mem FROM pairs p GROUP BY p.b, p.nm),
  buckets AS (SELECT sm.b, max((sm.h ->> 'cpus')::integer) AS cpus FROM samples sm GROUP BY sm.b)
  SELECT bk.b, bk.cpus, agg.nm, round(agg.cpu, 2), round(agg.mem, 1)
  FROM buckets bk LEFT JOIN agg ON agg.ab = bk.b
  ORDER BY 1, 3;
END $$;
REVOKE ALL ON FUNCTION customer_resource_samples(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_resource_samples(uuid, integer, integer) TO hosting_app;

-- Yönetici: host + tüm konteynerler, kova başına ortalama. Kova başına tek satır.
CREATE OR REPLACE FUNCTION sentinel_admin_samples(p_admin uuid, p_hours integer, p_bucket_minutes integer)
RETURNS TABLE(bucket_at timestamptz, host_json jsonb, containers_json jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_admin AND u.role = 'admin' AND u.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_hours IS NULL OR p_hours NOT BETWEEN 1 AND 720 OR p_bucket_minutes IS NULL OR p_bucket_minutes NOT BETWEEN 1 AND 1440 THEN
    RAISE EXCEPTION 'invalid window' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH samples AS (
    SELECT to_timestamp(floor(extract(epoch FROM s.sampled_at) / (p_bucket_minutes * 60)) * (p_bucket_minutes * 60)) AS b,
           s.sampled_at AS t, s.host AS h, s.containers AS c
    FROM sentinel_metric_samples s
    WHERE s.sampled_at >= now() - make_interval(hours => p_hours)
  ),
  hosts AS (
    SELECT sm.b, jsonb_build_object(
      'cpu', round(avg((sm.h ->> 'cpu')::numeric), 2),
      'mem_used_mb', round(avg((sm.h ->> 'mem_used_mb')::numeric), 1),
      'mem_total_mb', max((sm.h ->> 'mem_total_mb')::numeric),
      'cpus', max((sm.h ->> 'cpus')::numeric),
      'swap_used_mb', (array_agg((sm.h ->> 'swap_used_mb')::numeric ORDER BY sm.t DESC) FILTER (WHERE sm.h ? 'swap_used_mb'))[1],
      'load', (array_agg(sm.h -> 'load' ORDER BY sm.t DESC) FILTER (WHERE sm.h ? 'load'))[1]) AS hj
    FROM samples sm GROUP BY sm.b
  ),
  ctr AS (
    SELECT sm.b, e.key AS nm, avg((e.value ->> 0)::numeric) AS cpu, avg((e.value ->> 1)::numeric) AS mem
    FROM samples sm CROSS JOIN LATERAL jsonb_each(sm.c) e GROUP BY sm.b, e.key
  ),
  cj AS (
    SELECT ct.b, jsonb_object_agg(ct.nm, jsonb_build_array(round(ct.cpu, 2), round(ct.mem, 1))) AS j FROM ctr ct GROUP BY ct.b
  )
  SELECT hosts.b, hosts.hj, coalesce(cj.j, '{}'::jsonb) FROM hosts LEFT JOIN cj ON cj.b = hosts.b ORDER BY 1;
END $$;
REVOKE ALL ON FUNCTION sentinel_admin_samples(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sentinel_admin_samples(uuid, integer, integer) TO hosting_app;

-- Yapı yardımcı konteyneri: tam ad eşleşmesi, ham dakikalık örnekler. Yalnız sunucu çağırır (sahiplik denetimi
-- çağıranda yapılır: getBuild); kullanıcı bağlamıyla çağrılamaz.
CREATE OR REPLACE FUNCTION sentinel_container_samples(p_name text, p_from timestamptz, p_to timestamptz)
RETURNS TABLE(sample_time timestamptz, cpu_percent numeric, memory_mb numeric, host_cpus integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SENTINEL_SERVER_ONLY'; END IF;
  IF p_name IS NULL OR p_name !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$' OR p_from IS NULL OR p_to IS NULL
     OR p_to < p_from OR p_to - p_from > interval '48 hours' THEN
    RAISE EXCEPTION 'invalid window' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT s.sampled_at, (s.containers -> p_name ->> 0)::numeric, (s.containers -> p_name ->> 1)::numeric, (s.host ->> 'cpus')::integer
  FROM sentinel_metric_samples s
  WHERE s.sampled_at BETWEEN p_from AND p_to AND s.containers ? p_name
  ORDER BY 1 LIMIT 2000;
END $$;
REVOKE ALL ON FUNCTION sentinel_container_samples(text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sentinel_container_samples(text, timestamptz, timestamptz) TO hosting_app;

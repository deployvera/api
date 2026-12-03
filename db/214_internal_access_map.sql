-- 212 — Örnek Workspace: "Erişim haritası" (kim hangi projeye/servise nereden ve nasıl eriştiği).
-- Köprüler (scripts/ops/internal-workspace/pm2-bridge) Traefik JSON erişim günlüğünü dakikalık kovalara toplar; API her 60 sn'de çeker
-- (yalnız INTERNAL_MODE=true) ve aşağıdaki tablolara yazar. Ayrıca pm2/Windows servislerine gelen TCP bağlantıları örneklenir.
-- Tablolar yalnız SECURITY DEFINER fonksiyonlarıyla (yalnız sunucu bağlamı) okunur/yazılır; uygulama rolünün doğrudan erişimi yoktur.
-- Yönetici kapısı API'de (requireAdminUnlocked). Kişisel veri: istemci IP'leri; saklama 30 gün (ACCESS_RETENTION_DAYS), günlük temizlik.
-- Diğer kurulumlarda tablolar boş kalır, hiçbir şey yazmaz.
--
-- Geri almak: DROP FUNCTION access_last_ts(text); DROP FUNCTION access_ingest(text, jsonb);
--   DROP FUNCTION access_connections_ingest(text, timestamptz, jsonb); DROP FUNCTION access_prune(integer);
--   DROP FUNCTION access_rollup(timestamptz, text, text[]); DROP FUNCTION access_top_paths(timestamptz, text[], integer);
--   DROP FUNCTION access_probable_users(text[]); DROP FUNCTION access_connection_rollup(timestamptz);
--   DROP FUNCTION access_deployment_hosts(); DROP TABLE access_minutes, access_paths, connection_samples;

CREATE TABLE IF NOT EXISTS access_minutes (
    ts            timestamptz NOT NULL,           -- dakika başı (UTC)
    host_id       text        NOT NULL,           -- PM2_BRIDGES kimliği (hangi proxy makinesi)
    request_host  text        NOT NULL,
    client_ip     inet        NOT NULL,
    status_class  text        NOT NULL CHECK (status_class IN ('2xx', '3xx', '4xx', '5xx', '1xx', 'other')),
    ua_family     text        NOT NULL CHECK (ua_family IN ('browser', 'curl', 'bot', 'mobile', 'other')),
    count         integer     NOT NULL CHECK (count >= 0),
    dur_ms_sum    bigint      NOT NULL DEFAULT 0 CHECK (dur_ms_sum >= 0),
    PRIMARY KEY (ts, host_id, request_host, client_ip, status_class, ua_family)
);
CREATE INDEX IF NOT EXISTS access_minutes_host_ts_idx ON access_minutes (request_host, ts);
CREATE INDEX IF NOT EXISTS access_minutes_bridge_ts_idx ON access_minutes (host_id, ts DESC);

CREATE TABLE IF NOT EXISTS access_paths (
    ts            timestamptz NOT NULL,           -- saat başı (UTC)
    request_host  text        NOT NULL,
    path          text        NOT NULL,
    count         integer     NOT NULL CHECK (count >= 0),
    PRIMARY KEY (ts, request_host, path)
);

CREATE TABLE IF NOT EXISTS connection_samples (
    ts            timestamptz NOT NULL,
    host_id       text        NOT NULL,
    name          text        NOT NULL,
    kind          text        NOT NULL CHECK (kind IN ('pm2', 'winsvc')),
    remote_ip     inet        NOT NULL,
    local_port    integer     NOT NULL CHECK (local_port BETWEEN 0 AND 65535)
);
CREATE INDEX IF NOT EXISTS connection_samples_ts_idx ON connection_samples (ts);
CREATE INDEX IF NOT EXISTS connection_samples_host_idx ON connection_samples (host_id, name, ts DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['access_minutes', 'access_paths', 'connection_samples'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app') THEN
      EXECUTE format('REVOKE ALL ON %I FROM hosting_app', t);
    END IF;
  END LOOP;
END $$;

-- Bir köprü için en son yazılmış dakika (ilk çekimde NULL).
CREATE OR REPLACE FUNCTION access_last_ts(p_host text)
RETURNS timestamptz
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  RETURN (SELECT max(m.ts) FROM access_minutes m WHERE m.host_id = p_host);
END $$;

-- Köprü kovalarını yazar. Dakika satırları yinelenen teslimde idempotent (GREATEST); yol sayaçları yalnız
-- bu köprünün daha önce görmediği (en son ts'den YENİ) kovalar için eklenir, böylece yeniden çekim çift saymaz.
-- p_buckets: [{ts, rows:[{host, ip, statusClass, ua, count, durMsSum}], paths:[{host, path, count}]}]
CREATE OR REPLACE FUNCTION access_ingest(p_host text, p_buckets jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_last timestamptz;
  v_rows integer;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  IF p_host IS NULL OR p_host !~ '^[a-z0-9][a-z0-9_-]{0,31}$' THEN RAISE EXCEPTION 'invalid host' USING ERRCODE = '22023'; END IF;
  IF p_buckets IS NULL OR jsonb_typeof(p_buckets) <> 'array' OR jsonb_array_length(p_buckets) > 200 THEN
    RAISE EXCEPTION 'invalid buckets' USING ERRCODE = '22023';
  END IF;
  SELECT max(m.ts) INTO v_last FROM access_minutes m WHERE m.host_id = p_host;

  -- Yollar önce (v_last, dakika yazılmadan önceki değerdir).
  INSERT INTO access_paths (ts, request_host, path, count)
  SELECT date_trunc('hour', (b ->> 'ts')::timestamptz), pth ->> 'host', left(pth ->> 'path', 200), sum((pth ->> 'count')::integer)::integer
  FROM jsonb_array_elements(p_buckets) b
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(b -> 'paths', '[]'::jsonb)) pth
  WHERE (v_last IS NULL OR (b ->> 'ts')::timestamptz > v_last)
    AND length(pth ->> 'host') BETWEEN 1 AND 253 AND (pth ->> 'count')::integer >= 0
  GROUP BY 1, 2, 3
  ON CONFLICT (ts, request_host, path) DO UPDATE SET count = access_paths.count + EXCLUDED.count;

  INSERT INTO access_minutes (ts, host_id, request_host, client_ip, status_class, ua_family, count, dur_ms_sum)
  SELECT (b ->> 'ts')::timestamptz, p_host, r ->> 'host', (r ->> 'ip')::inet, r ->> 'statusClass', r ->> 'ua',
         sum((r ->> 'count')::integer)::integer, sum(COALESCE((r ->> 'durMsSum')::bigint, 0))
  FROM jsonb_array_elements(p_buckets) b
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(b -> 'rows', '[]'::jsonb)) r
  WHERE length(r ->> 'host') BETWEEN 1 AND 253
  GROUP BY 1, 3, 4, 5, 6
  ON CONFLICT (ts, host_id, request_host, client_ip, status_class, ua_family)
  DO UPDATE SET count = GREATEST(access_minutes.count, EXCLUDED.count),
                dur_ms_sum = GREATEST(access_minutes.dur_ms_sum, EXCLUDED.dur_ms_sum);
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Bağlantı örnekleri: p_rows [{name, kind, remoteIp, localPort}] (yoklama başına tekilleştirilmiş).
CREATE OR REPLACE FUNCTION access_connections_ingest(p_host text, p_ts timestamptz, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_rows integer;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  IF p_host IS NULL OR p_host !~ '^[a-z0-9][a-z0-9_-]{0,31}$' THEN RAISE EXCEPTION 'invalid host' USING ERRCODE = '22023'; END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 2000 THEN
    RAISE EXCEPTION 'invalid rows' USING ERRCODE = '22023';
  END IF;
  INSERT INTO connection_samples (ts, host_id, name, kind, remote_ip, local_port)
  SELECT p_ts, p_host, left(r ->> 'name', 256), r ->> 'kind', (r ->> 'remoteIp')::inet, (r ->> 'localPort')::integer
  FROM jsonb_array_elements(p_rows) r;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Saklama: p_days'ten eski satırlar silinir (en az 1 gün). Silinen toplam satır sayısı döner.
CREATE OR REPLACE FUNCTION access_prune(p_days integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_cut timestamptz; a integer; b integer; c integer;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  IF p_days IS NULL OR p_days < 1 OR p_days > 3650 THEN RAISE EXCEPTION 'invalid retention' USING ERRCODE = '22023'; END IF;
  v_cut := now() - make_interval(days => p_days);
  DELETE FROM access_minutes WHERE ts < v_cut; GET DIAGNOSTICS a = ROW_COUNT;
  DELETE FROM access_paths WHERE ts < date_trunc('hour', v_cut); GET DIAGNOSTICS b = ROW_COUNT;
  DELETE FROM connection_samples WHERE ts < v_cut; GET DIAGNOSTICS c = ROW_COUNT;
  RETURN a + b + c;
END $$;

-- Özet için dakikaları saat ya da güne (Europe/Istanbul) indirger. p_hosts doluysa yalnız o istek adları.
CREATE OR REPLACE FUNCTION access_rollup(p_since timestamptz, p_bucket text, p_hosts text[] DEFAULT NULL)
RETURNS TABLE (bucket timestamptz, request_host text, client_ip text, status_class text, ua_family text, requests bigint, dur_ms_sum bigint, last_seen timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  IF p_bucket NOT IN ('hour', 'day') OR p_since IS NULL THEN RAISE EXCEPTION 'invalid window' USING ERRCODE = '22023'; END IF;
  RETURN QUERY
  SELECT date_trunc(p_bucket, m.ts AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul',
         m.request_host, host(m.client_ip), m.status_class, m.ua_family, sum(m.count)::bigint, sum(m.dur_ms_sum)::bigint, max(m.ts)
  FROM access_minutes m
  WHERE m.ts >= p_since AND (p_hosts IS NULL OR m.request_host = ANY(p_hosts))
  GROUP BY 1, 2, 3, 4, 5
  ORDER BY 1
  LIMIT 60000;
END $$;

CREATE OR REPLACE FUNCTION access_top_paths(p_since timestamptz, p_hosts text[], p_limit integer DEFAULT 20)
RETURNS TABLE (request_host text, path text, requests bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  RETURN QUERY
  SELECT p.request_host, p.path, sum(p.count)::bigint AS requests
  FROM access_paths p
  WHERE p.ts >= date_trunc('hour', p_since) AND (p_hosts IS NULL OR p.request_host = ANY(p_hosts))
  GROUP BY p.request_host, p.path
  ORDER BY requests DESC, p.path
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
END $$;

-- Bir IP'yi en son kullanan en çok 3 hesap ("olası kullanıcı"; giriş/oturum kayıtlarından, user_ip_history).
CREATE OR REPLACE FUNCTION access_probable_users(p_ips text[])
RETURNS TABLE (ip text, user_id uuid, email text, name text, last_seen_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  IF p_ips IS NULL OR cardinality(p_ips) = 0 OR cardinality(p_ips) > 500 THEN RETURN; END IF;
  RETURN QUERY
  SELECT t.ip, t.user_id, t.email, t.name, t.last_seen_at
  FROM (
    SELECT h.ip, h.user_id, u.email::text AS email, u.name::text AS name, h.last_seen_at,
           row_number() OVER (PARTITION BY h.ip ORDER BY h.last_seen_at DESC) AS rn
    FROM user_ip_history h JOIN users u ON u.id = h.user_id
    WHERE h.ip = ANY(p_ips)
  ) t
  WHERE t.rn <= 3
  ORDER BY t.ip, t.last_seen_at DESC;
END $$;

-- Bağlantı örneklerinin özeti: her (köprü, servis, uzak IP, yerel port) için örnek sayısı ve ilk/son görülme.
CREATE OR REPLACE FUNCTION access_connection_rollup(p_since timestamptz)
RETURNS TABLE (host_id text, name text, kind text, remote_ip text, local_port integer, samples bigint, first_seen timestamptz, last_seen timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  RETURN QUERY
  SELECT c.host_id, c.name, c.kind, host(c.remote_ip), c.local_port, count(*)::bigint, min(c.ts), max(c.ts)
  FROM connection_samples c
  WHERE c.ts >= p_since
  GROUP BY c.host_id, c.name, c.kind, c.remote_ip, c.local_port
  ORDER BY max(c.ts) DESC
  LIMIT 5000;
END $$;

-- İstek adı -> proje eşlemesi için tüm projelerin adresleri (RLS'i aşar; yalnız sunucu, yönetici kapısı API'de).
CREATE OR REPLACE FUNCTION access_deployment_hosts()
RETURNS TABLE (id uuid, name text, kind text, status text, adopted boolean, owner_email text,
               domain text, custom_domain text, public_domain text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_SERVER_ONLY'; END IF;
  RETURN QUERY
  SELECT d.id, d.name::text, d.coolify_resource_kind::text, d.status::text, d.adopted, u.email::text,
         d.domain::text, d.custom_domain::text, d.public_domain::text
  FROM deployments d LEFT JOIN users u ON u.id = d.user_id
  WHERE d.domain IS NOT NULL OR d.custom_domain IS NOT NULL OR d.public_domain IS NOT NULL;
END $$;

REVOKE ALL ON FUNCTION access_last_ts(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_ingest(text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_connections_ingest(text, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_prune(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_rollup(timestamptz, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_top_paths(timestamptz, text[], integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_probable_users(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_connection_rollup(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION access_deployment_hosts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access_last_ts(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_ingest(text, jsonb) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_connections_ingest(text, timestamptz, jsonb) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_prune(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_rollup(timestamptz, text, text[]) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_top_paths(timestamptz, text[], integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_probable_users(text[]) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_connection_rollup(timestamptz) TO hosting_app;
GRANT EXECUTE ON FUNCTION access_deployment_hosts() TO hosting_app;

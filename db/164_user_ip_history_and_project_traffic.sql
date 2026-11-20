-- 164 — Kalıcı kullanıcı IP geçmişi (refresh_tokens + login_events + password_resets + geo_traffic_log geri doldurma),
-- 28/28 doğrulanan kullanıcının ülke/IP eşleşmesi ve proje bazlı Traefik edge trafik analitiği.

ALTER TABLE user_ip_history
    ADD COLUMN IF NOT EXISTS sources text[] NOT NULL DEFAULT ARRAY[]::text[],
    ADD COLUMN IF NOT EXISTS last_user_agent text;

-- 1) Mevcut kullanıcıların signup_ip ve last_seen_ip alanlarını refresh_tokens, login_events ve password_resets'ten tamamla.
WITH all_user_ips AS (
    SELECT user_id, trim(ip) AS ip, created_at AS ts, user_agent, 'session'::text AS src
    FROM refresh_tokens
    WHERE user_id IS NOT NULL AND ip IS NOT NULL AND trim(ip) <> ''
    UNION ALL
    SELECT user_id, trim(ip) AS ip, created_at AS ts, user_agent, 'login'::text AS src
    FROM login_events
    WHERE user_id IS NOT NULL AND ip IS NOT NULL AND trim(ip) <> ''
    UNION ALL
    SELECT user_id, trim(ip) AS ip, created_at AS ts, user_agent, 'api'::text AS src
    FROM geo_traffic_log
    WHERE user_id IS NOT NULL AND ip IS NOT NULL AND trim(ip) <> ''
    UNION ALL
    SELECT user_id, trim(ip) AS ip, created_at AS ts, NULL::text AS user_agent, 'password_reset'::text AS src
    FROM password_resets
    WHERE user_id IS NOT NULL AND ip IS NOT NULL AND trim(ip) <> ''
),
filtered_ips AS (
    SELECT *
    FROM all_user_ips
    WHERE ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0')
),
first_ip AS (
    SELECT DISTINCT ON (user_id) user_id, ip, ts, user_agent
    FROM filtered_ips
    ORDER BY user_id, ts ASC
),
latest_ip AS (
    SELECT DISTINCT ON (user_id) user_id, ip, ts, user_agent
    FROM filtered_ips
    ORDER BY user_id, ts DESC
)
UPDATE users u
SET signup_ip = COALESCE(NULLIF(trim(u.signup_ip), ''), first_ip.ip),
    signup_user_agent = COALESCE(NULLIF(trim(u.signup_user_agent), ''), first_ip.user_agent),
    last_seen_ip = COALESCE(NULLIF(trim(u.last_seen_ip), ''), latest_ip.ip, first_ip.ip),
    last_seen_at = GREATEST(COALESCE(u.last_seen_at, latest_ip.ts), latest_ip.ts)
FROM first_ip
LEFT JOIN latest_ip ON latest_ip.user_id = first_ip.user_id
WHERE u.id = first_ip.user_id
  AND (
      NULLIF(trim(COALESCE(u.signup_ip, '')), '') IS NULL
      OR NULLIF(trim(COALESCE(u.last_seen_ip, '')), '') IS NULL
  );

-- 2) Tüm tarihsel IP kayıtlarını user_ip_history içine birleştir.
WITH raw_history AS (
    SELECT
        u.id AS user_id,
        trim(u.signup_ip) AS ip,
        geo_normalize_country_code(COALESCE(NULLIF(u.signup_country_code, ''), g.country_code)) AS cc,
        COALESCE(NULLIF(u.signup_country, ''), g.country_name) AS cn,
        COALESCE(NULLIF(u.signup_region, ''), g.region) AS rg,
        COALESCE(NULLIF(u.signup_city, ''), g.city) AS ct,
        g.isp AS isp,
        u.created_at AS ts,
        u.signup_user_agent AS ua,
        'signup'::text AS src
    FROM users u
    LEFT JOIN ip_geo_cache g ON g.ip = trim(u.signup_ip)
    WHERE NULLIF(trim(COALESCE(u.signup_ip, '')), '') IS NOT NULL
    UNION ALL
    SELECT
        rt.user_id,
        trim(rt.ip) AS ip,
        geo_normalize_country_code(g.country_code) AS cc,
        g.country_name AS cn,
        g.region AS rg,
        g.city AS ct,
        g.isp AS isp,
        rt.created_at AS ts,
        rt.user_agent AS ua,
        'session'::text AS src
    FROM refresh_tokens rt
    LEFT JOIN ip_geo_cache g ON g.ip = trim(rt.ip)
    WHERE rt.user_id IS NOT NULL AND NULLIF(trim(COALESCE(rt.ip, '')), '') IS NOT NULL
    UNION ALL
    SELECT
        le.user_id,
        trim(le.ip) AS ip,
        geo_normalize_country_code(g.country_code) AS cc,
        g.country_name AS cn,
        g.region AS rg,
        g.city AS ct,
        g.isp AS isp,
        le.created_at AS ts,
        le.user_agent AS ua,
        'login'::text AS src
    FROM login_events le
    LEFT JOIN ip_geo_cache g ON g.ip = trim(le.ip)
    WHERE le.user_id IS NOT NULL AND NULLIF(trim(COALESCE(le.ip, '')), '') IS NOT NULL
    UNION ALL
    SELECT
        gt.user_id,
        trim(gt.ip) AS ip,
        geo_normalize_country_code(COALESCE(gt.country_code, g.country_code)) AS cc,
        COALESCE(gt.country_name, g.country_name) AS cn,
        COALESCE(gt.region, g.region) AS rg,
        COALESCE(gt.city, g.city) AS ct,
        COALESCE(gt.isp, g.isp) AS isp,
        gt.created_at AS ts,
        gt.user_agent AS ua,
        'api'::text AS src
    FROM geo_traffic_log gt
    LEFT JOIN ip_geo_cache g ON g.ip = trim(gt.ip)
    WHERE gt.user_id IS NOT NULL AND NULLIF(trim(COALESCE(gt.ip, '')), '') IS NOT NULL
    UNION ALL
    SELECT
        pr.user_id,
        trim(pr.ip) AS ip,
        geo_normalize_country_code(g.country_code) AS cc,
        g.country_name AS cn,
        g.region AS rg,
        g.city AS ct,
        g.isp AS isp,
        pr.created_at AS ts,
        NULL::text AS ua,
        'password_reset'::text AS src
    FROM password_resets pr
    LEFT JOIN ip_geo_cache g ON g.ip = trim(pr.ip)
    WHERE pr.user_id IS NOT NULL AND NULLIF(trim(COALESCE(pr.ip, '')), '') IS NOT NULL
)
INSERT INTO user_ip_history (
    user_id, ip, country_code, country_name, region, city, isp,
    first_seen_at, last_seen_at, seen_count, sources, last_user_agent
)
SELECT
    rh.user_id,
    rh.ip,
    MAX(rh.cc),
    MAX(rh.cn),
    MAX(rh.rg),
    MAX(rh.ct),
    MAX(rh.isp),
    MIN(rh.ts),
    MAX(rh.ts),
    COUNT(*)::integer,
    ARRAY_AGG(DISTINCT rh.src ORDER BY rh.src),
    (ARRAY_REMOVE(ARRAY_AGG(rh.ua ORDER BY rh.ts DESC), NULL))[1]
FROM raw_history rh
WHERE rh.ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0')
GROUP BY rh.user_id, rh.ip
ON CONFLICT (user_id, ip) DO UPDATE
    SET country_code = COALESCE(user_ip_history.country_code, EXCLUDED.country_code),
        country_name = COALESCE(user_ip_history.country_name, EXCLUDED.country_name),
        region = COALESCE(user_ip_history.region, EXCLUDED.region),
        city = COALESCE(user_ip_history.city, EXCLUDED.city),
        isp = COALESCE(user_ip_history.isp, EXCLUDED.isp),
        first_seen_at = LEAST(user_ip_history.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at = GREATEST(user_ip_history.last_seen_at, EXCLUDED.last_seen_at),
        seen_count = GREATEST(user_ip_history.seen_count, EXCLUDED.seen_count),
        sources = (
            SELECT ARRAY_AGG(DISTINCT s ORDER BY s)
            FROM unnest(COALESCE(user_ip_history.sources, ARRAY[]::text[]) || COALESCE(EXCLUDED.sources, ARRAY[]::text[])) s
        ),
        last_user_agent = COALESCE(EXCLUDED.last_user_agent, user_ip_history.last_user_agent);

-- Önbellekte bulunan IP'lerden users tablosundaki eksik ülke/şehir alanlarını doldur.
UPDATE users u
SET signup_country_code = COALESCE(NULLIF(u.signup_country_code, ''), geo_normalize_country_code(g.country_code)),
    signup_country = COALESCE(NULLIF(u.signup_country, ''), g.country_name),
    signup_region = COALESCE(NULLIF(u.signup_region, ''), g.region),
    signup_city = COALESCE(NULLIF(u.signup_city, ''), g.city)
FROM ip_geo_cache g
WHERE g.ip = COALESCE(NULLIF(u.signup_ip, ''), NULLIF(u.last_seen_ip, ''))
  AND (u.signup_country_code IS NULL OR u.signup_city IS NULL);

-- 3) refresh_tokens, login_events ve password_resets eklendiğinde otomatik user_ip_history + users.signup_ip/last_seen_ip kaydı.
CREATE OR REPLACE FUNCTION trg_sync_user_ip_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_ip text := NULLIF(left(trim(COALESCE(NEW.ip, '')), 80), '');
    ua text := NULL;
    src text := TG_ARGV[0];
    cached_row ip_geo_cache;
BEGIN
    IF NEW.user_id IS NULL OR clean_ip IS NULL OR clean_ip IN ('unknown', '127.0.0.1', '::1', '0.0.0.0') THEN
        RETURN NEW;
    END IF;

    IF TG_TABLE_NAME IN ('refresh_tokens', 'login_events') THEN
        ua := NULLIF(left(trim(COALESCE(NEW.user_agent, '')), 500), '');
    END IF;

    SELECT * INTO cached_row FROM ip_geo_cache WHERE ip = clean_ip LIMIT 1;

    UPDATE users
    SET signup_ip = COALESCE(NULLIF(signup_ip, ''), clean_ip),
        signup_user_agent = COALESCE(NULLIF(signup_user_agent, ''), ua),
        signup_country_code = COALESCE(NULLIF(signup_country_code, ''), geo_normalize_country_code(cached_row.country_code)),
        signup_country = COALESCE(NULLIF(signup_country, ''), cached_row.country_name),
        signup_region = COALESCE(NULLIF(signup_region, ''), cached_row.region),
        signup_city = COALESCE(NULLIF(signup_city, ''), cached_row.city),
        last_seen_ip = clean_ip,
        last_seen_at = NOW()
    WHERE id = NEW.user_id;

    INSERT INTO user_ip_history (
        user_id, ip, country_code, country_name, region, city, isp,
        first_seen_at, last_seen_at, seen_count, sources, last_user_agent
    ) VALUES (
        NEW.user_id,
        clean_ip,
        geo_normalize_country_code(cached_row.country_code),
        cached_row.country_name,
        cached_row.region,
        cached_row.city,
        cached_row.isp,
        COALESCE(NEW.created_at, NOW()),
        NOW(),
        1,
        ARRAY[COALESCE(src, 'session')],
        ua
    )
    ON CONFLICT (user_id, ip) DO UPDATE
        SET country_code = COALESCE(user_ip_history.country_code, EXCLUDED.country_code),
            country_name = COALESCE(user_ip_history.country_name, EXCLUDED.country_name),
            region = COALESCE(user_ip_history.region, EXCLUDED.region),
            city = COALESCE(user_ip_history.city, EXCLUDED.city),
            isp = COALESCE(user_ip_history.isp, EXCLUDED.isp),
            last_seen_at = NOW(),
            seen_count = user_ip_history.seen_count + 1,
            sources = (
                SELECT ARRAY_AGG(DISTINCT s ORDER BY s)
                FROM unnest(COALESCE(user_ip_history.sources, ARRAY[]::text[]) || EXCLUDED.sources) s
            ),
            last_user_agent = COALESCE(EXCLUDED.last_user_agent, user_ip_history.last_user_agent);

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS refresh_tokens_sync_ip_history_trg ON refresh_tokens;
CREATE TRIGGER refresh_tokens_sync_ip_history_trg
    AFTER INSERT ON refresh_tokens
    FOR EACH ROW EXECUTE FUNCTION trg_sync_user_ip_event('session');

DROP TRIGGER IF EXISTS login_events_sync_ip_history_trg ON login_events;
CREATE TRIGGER login_events_sync_ip_history_trg
    AFTER INSERT ON login_events
    FOR EACH ROW EXECUTE FUNCTION trg_sync_user_ip_event('login');

DROP TRIGGER IF EXISTS password_resets_sync_ip_history_trg ON password_resets;
CREATE TRIGGER password_resets_sync_ip_history_trg
    AFTER INSERT ON password_resets
    FOR EACH ROW EXECUTE FUNCTION trg_sync_user_ip_event('password_reset');

-- 4) Proje (deployment) bazlı Traefik edge trafik tabloları.
CREATE TABLE IF NOT EXISTS deployment_traffic_daily (
    coolify_app_uuid text NOT NULL,
    day date NOT NULL,
    total_requests bigint NOT NULL DEFAULT 0,
    status_2xx bigint NOT NULL DEFAULT 0,
    status_3xx bigint NOT NULL DEFAULT 0,
    status_4xx bigint NOT NULL DEFAULT 0,
    status_5xx bigint NOT NULL DEFAULT 0,
    total_duration_ms bigint NOT NULL DEFAULT 0,
    first_request_at timestamptz,
    last_request_at timestamptz,
    PRIMARY KEY (coolify_app_uuid, day)
);

CREATE INDEX IF NOT EXISTS deployment_traffic_daily_day_idx ON deployment_traffic_daily (day DESC, coolify_app_uuid);

CREATE TABLE IF NOT EXISTS deployment_traffic_ips (
    coolify_app_uuid text NOT NULL,
    day date NOT NULL,
    ip text NOT NULL,
    request_count bigint NOT NULL DEFAULT 0,
    status_2xx bigint NOT NULL DEFAULT 0,
    status_3xx bigint NOT NULL DEFAULT 0,
    status_4xx bigint NOT NULL DEFAULT 0,
    status_5xx bigint NOT NULL DEFAULT 0,
    first_seen_at timestamptz,
    last_seen_at timestamptz,
    last_method text,
    PRIMARY KEY (coolify_app_uuid, day, ip)
);

CREATE INDEX IF NOT EXISTS deployment_traffic_ips_app_day_idx ON deployment_traffic_ips (coolify_app_uuid, day DESC, request_count DESC);
CREATE INDEX IF NOT EXISTS deployment_traffic_ips_ip_idx ON deployment_traffic_ips (ip);

CREATE TABLE IF NOT EXISTS edge_traffic_ingest_checkpoints (
    file_key text PRIMARY KEY,
    last_offset bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT NOW()
);

ALTER TABLE deployment_traffic_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_traffic_ips ENABLE ROW LEVEL SECURITY;
ALTER TABLE edge_traffic_ingest_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE deployment_traffic_daily, deployment_traffic_ips, edge_traffic_ingest_checkpoints FROM PUBLIC;

-- 5) IP Geo önbelleği güncellendiğinde user_ip_history ve users kayıtlarını da besle.
CREATE OR REPLACE FUNCTION geo_upsert_ip_cache(
    p_ip text,
    p_country_code text,
    p_country_name text,
    p_region text,
    p_city text,
    p_isp text,
    p_org text,
    p_timezone text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_ip text := NULLIF(left(trim(COALESCE(p_ip, '')), 80), '');
    cc text := geo_normalize_country_code(p_country_code);
    cn text := NULLIF(left(trim(COALESCE(p_country_name, '')), 120), '');
    rg text := NULLIF(left(trim(COALESCE(p_region, '')), 120), '');
    ct text := NULLIF(left(trim(COALESCE(p_city, '')), 120), '');
    isp_clean text := NULLIF(left(trim(COALESCE(p_isp, '')), 160), '');
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    IF clean_ip IS NULL THEN RETURN; END IF;

    INSERT INTO ip_geo_cache (ip, country_code, country_name, region, city, isp, org, timezone, resolved_at)
    VALUES (
        clean_ip, cc, cn, rg, ct, isp_clean,
        NULLIF(left(trim(COALESCE(p_org, '')), 160), ''),
        NULLIF(left(trim(COALESCE(p_timezone, '')), 80), ''),
        NOW()
    )
    ON CONFLICT (ip) DO UPDATE
        SET country_code = COALESCE(EXCLUDED.country_code, ip_geo_cache.country_code),
            country_name = COALESCE(EXCLUDED.country_name, ip_geo_cache.country_name),
            region = COALESCE(EXCLUDED.region, ip_geo_cache.region),
            city = COALESCE(EXCLUDED.city, ip_geo_cache.city),
            isp = COALESCE(EXCLUDED.isp, ip_geo_cache.isp),
            org = COALESCE(EXCLUDED.org, ip_geo_cache.org),
            timezone = COALESCE(EXCLUDED.timezone, ip_geo_cache.timezone),
            resolved_at = NOW();

    IF cc IS NOT NULL OR ct IS NOT NULL THEN
        UPDATE users
        SET signup_country_code = COALESCE(NULLIF(signup_country_code, ''), cc),
            signup_country = COALESCE(NULLIF(signup_country, ''), cn),
            signup_region = COALESCE(NULLIF(signup_region, ''), rg),
            signup_city = COALESCE(NULLIF(signup_city, ''), ct)
        WHERE (signup_ip = clean_ip OR (signup_ip IS NULL AND last_seen_ip = clean_ip))
          AND (signup_country_code IS NULL OR signup_city IS NULL);

        UPDATE user_ip_history
        SET country_code = COALESCE(NULLIF(country_code, ''), cc),
            country_name = COALESCE(NULLIF(country_name, ''), cn),
            region = COALESCE(NULLIF(region, ''), rg),
            city = COALESCE(NULLIF(city, ''), ct),
            isp = COALESCE(NULLIF(isp, ''), isp_clean)
        WHERE ip = clean_ip
          AND (country_code IS NULL OR city IS NULL OR isp IS NULL);

        UPDATE geo_traffic_log
        SET country_code = COALESCE(NULLIF(country_code, ''), cc),
            country_name = COALESCE(NULLIF(country_name, ''), cn),
            region = COALESCE(NULLIF(region, ''), rg),
            city = COALESCE(NULLIF(city, ''), ct),
            isp = COALESCE(NULLIF(isp, ''), isp_clean)
        WHERE ip = clean_ip
          AND (country_code IS NULL OR city IS NULL);
    END IF;
END;
$$;

-- 6) Çözülmemiş IP listesine refresh_tokens, user_ip_history ve proje ziyaretçi IP'lerini dahil et.
DROP FUNCTION IF EXISTS geo_list_unresolved_ips(integer);
CREATE FUNCTION geo_list_unresolved_ips(p_limit integer DEFAULT 40)
RETURNS TABLE(ip text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH candidates AS (
        SELECT trim(u.signup_ip) AS ip, 1 AS prio, u.created_at AS ts
        FROM users u
        WHERE u.signup_ip IS NOT NULL AND u.role <> 'admin'
        UNION ALL
        SELECT trim(h.ip) AS ip, 1 AS prio, h.last_seen_at AS ts
        FROM user_ip_history h
        WHERE h.ip IS NOT NULL
        UNION ALL
        SELECT trim(rt.ip) AS ip, 1 AS prio, rt.created_at AS ts
        FROM refresh_tokens rt
        WHERE rt.ip IS NOT NULL
        UNION ALL
        SELECT trim(le.ip) AS ip, 1 AS prio, le.created_at AS ts
        FROM login_events le
        WHERE le.ip IS NOT NULL
        UNION ALL
        SELECT trim(dti.ip) AS ip, 2 AS prio, COALESCE(dti.last_seen_at, dti.day::timestamptz) AS ts
        FROM deployment_traffic_ips dti
        WHERE dti.ip IS NOT NULL
        UNION ALL
        SELECT trim(gt.ip) AS ip, CASE WHEN gt.user_id IS NOT NULL THEN 2 ELSE 3 END AS prio, gt.created_at AS ts
        FROM geo_traffic_log gt
        WHERE gt.ip IS NOT NULL
    )
    SELECT c.ip
    FROM candidates c
    LEFT JOIN ip_geo_cache g ON g.ip = c.ip
    WHERE g.ip IS NULL
      AND c.ip <> ''
      AND c.ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0')
      AND c.ip !~ '^(10\.|127\.|192\.168\.|0\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.|fe80:|fc00:|fd00:)'
      AND c.ip ~ '^[0-9a-fA-F:.]+$'
    GROUP BY c.ip
    ORDER BY MIN(c.prio) ASC, MAX(c.ts) DESC
    LIMIT greatest(1, least(p_limit, 100));
$$;

-- 7) Edge trafik ingest fonksiyonları (yalnız sunucu tarafından çağrılır).
CREATE OR REPLACE FUNCTION edge_traffic_get_checkpoints()
RETURNS TABLE(file_key text, last_offset bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT file_key, last_offset FROM edge_traffic_ingest_checkpoints;
$$;

CREATE OR REPLACE FUNCTION ingest_deployment_edge_traffic(
    p_checkpoints jsonb,
    p_daily jsonb,
    p_ips jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    daily_upserted integer := 0;
    ips_upserted integer := 0;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'EDGE_TRAFFIC_SERVER_ONLY';
    END IF;

    IF jsonb_typeof(p_daily) = 'array' AND jsonb_array_length(p_daily) > 0 THEN
        INSERT INTO deployment_traffic_daily (
            coolify_app_uuid, day, total_requests,
            status_2xx, status_3xx, status_4xx, status_5xx,
            total_duration_ms, first_request_at, last_request_at
        )
        SELECT
            trim(item->>'app_uuid'),
            (item->>'day')::date,
            GREATEST(0, COALESCE((item->>'total_requests')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_2xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_3xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_4xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_5xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'total_duration_ms')::bigint, 0)),
            NULLIF(item->>'first_request_at', '')::timestamptz,
            NULLIF(item->>'last_request_at', '')::timestamptz
        FROM jsonb_array_elements(p_daily) item
        WHERE NULLIF(trim(item->>'app_uuid'), '') IS NOT NULL
          AND NULLIF(item->>'day', '') IS NOT NULL
        ON CONFLICT (coolify_app_uuid, day) DO UPDATE
            SET total_requests = deployment_traffic_daily.total_requests + EXCLUDED.total_requests,
                status_2xx = deployment_traffic_daily.status_2xx + EXCLUDED.status_2xx,
                status_3xx = deployment_traffic_daily.status_3xx + EXCLUDED.status_3xx,
                status_4xx = deployment_traffic_daily.status_4xx + EXCLUDED.status_4xx,
                status_5xx = deployment_traffic_daily.status_5xx + EXCLUDED.status_5xx,
                total_duration_ms = deployment_traffic_daily.total_duration_ms + EXCLUDED.total_duration_ms,
                first_request_at = LEAST(COALESCE(deployment_traffic_daily.first_request_at, EXCLUDED.first_request_at), COALESCE(EXCLUDED.first_request_at, deployment_traffic_daily.first_request_at)),
                last_request_at = GREATEST(COALESCE(deployment_traffic_daily.last_request_at, EXCLUDED.last_request_at), COALESCE(EXCLUDED.last_request_at, deployment_traffic_daily.last_request_at));
        GET DIAGNOSTICS daily_upserted = ROW_COUNT;
    END IF;

    IF jsonb_typeof(p_ips) = 'array' AND jsonb_array_length(p_ips) > 0 THEN
        INSERT INTO deployment_traffic_ips (
            coolify_app_uuid, day, ip, request_count,
            status_2xx, status_3xx, status_4xx, status_5xx,
            first_seen_at, last_seen_at, last_method
        )
        SELECT
            trim(item->>'app_uuid'),
            (item->>'day')::date,
            left(trim(item->>'ip'), 80),
            GREATEST(0, COALESCE((item->>'request_count')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_2xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_3xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_4xx')::bigint, 0)),
            GREATEST(0, COALESCE((item->>'status_5xx')::bigint, 0)),
            NULLIF(item->>'first_seen_at', '')::timestamptz,
            NULLIF(item->>'last_seen_at', '')::timestamptz,
            left(upper(COALESCE(item->>'last_method', 'GET')), 12)
        FROM jsonb_array_elements(p_ips) item
        WHERE NULLIF(trim(item->>'app_uuid'), '') IS NOT NULL
          AND NULLIF(item->>'day', '') IS NOT NULL
          AND NULLIF(trim(item->>'ip'), '') IS NOT NULL
        ON CONFLICT (coolify_app_uuid, day, ip) DO UPDATE
            SET request_count = deployment_traffic_ips.request_count + EXCLUDED.request_count,
                status_2xx = deployment_traffic_ips.status_2xx + EXCLUDED.status_2xx,
                status_3xx = deployment_traffic_ips.status_3xx + EXCLUDED.status_3xx,
                status_4xx = deployment_traffic_ips.status_4xx + EXCLUDED.status_4xx,
                status_5xx = deployment_traffic_ips.status_5xx + EXCLUDED.status_5xx,
                first_seen_at = LEAST(COALESCE(deployment_traffic_ips.first_seen_at, EXCLUDED.first_seen_at), COALESCE(EXCLUDED.first_seen_at, deployment_traffic_ips.first_seen_at)),
                last_seen_at = GREATEST(COALESCE(deployment_traffic_ips.last_seen_at, EXCLUDED.last_seen_at), COALESCE(EXCLUDED.last_seen_at, deployment_traffic_ips.last_seen_at)),
                last_method = COALESCE(EXCLUDED.last_method, deployment_traffic_ips.last_method);
        GET DIAGNOSTICS ips_upserted = ROW_COUNT;
    END IF;

    IF jsonb_typeof(p_checkpoints) = 'array' AND jsonb_array_length(p_checkpoints) > 0 THEN
        INSERT INTO edge_traffic_ingest_checkpoints (file_key, last_offset, updated_at)
        SELECT
            trim(item->>'file_key'),
            GREATEST(0, COALESCE((item->>'last_offset')::bigint, 0)),
            NOW()
        FROM jsonb_array_elements(p_checkpoints) item
        WHERE NULLIF(trim(item->>'file_key'), '') IS NOT NULL
        ON CONFLICT (file_key) DO UPDATE
            SET last_offset = EXCLUDED.last_offset,
                updated_at = NOW();
    END IF;

    RETURN jsonb_build_object('dailyUpserted', daily_upserted, 'ipsUpserted', ips_upserted);
END;
$$;

-- 8) admin_users_geo_map, admin_user_geo_detail ve admin_audience_report güncellemesi (refresh_tokens + user_ip_history + ortak IP tespiti + proje trafik özeti).
CREATE OR REPLACE FUNCTION admin_users_geo_map(p_admin_id uuid, p_user_ids uuid[])
RETURNS TABLE(
    user_id uuid,
    signup_ip text,
    country_code text,
    country_name text,
    city text,
    isp text,
    source text,
    medium text,
    referrer_host text,
    last_seen_ip text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        u.id AS user_id,
        COALESCE(NULLIF(u.signup_ip, ''), fh.ip, fl.ip, gt_u.ip) AS signup_ip,
        COALESCE(
            geo_normalize_country_code(u.signup_country_code),
            geo_normalize_country_code(g.country_code),
            geo_normalize_country_code(fh.country_code),
            geo_normalize_country_code(lh.country_code),
            geo_normalize_country_code(gt_u.country_code),
            geo_normalize_country_code(u.country)
        ) AS country_code,
        COALESCE(
            NULLIF(u.signup_country, ''),
            g.country_name,
            fh.country_name,
            lh.country_name,
            gt_u.country_name,
            CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END
        ) AS country_name,
        COALESCE(NULLIF(u.signup_city, ''), g.city, fh.city, lh.city, gt_u.city, NULLIF(trim(u.city), '')) AS city,
        COALESCE(g.isp, fh.isp, lh.isp, gt_u.isp) AS isp,
        ma.source::text AS source,
        ma.medium::text AS medium,
        ma.referrer_host::text AS referrer_host,
        COALESCE(NULLIF(u.last_seen_ip, ''), lh.ip, ll.ip, gt_u.ip, fh.ip) AS last_seen_ip
    FROM users u
    LEFT JOIN LATERAL (
        SELECT h.ip, h.country_code, h.country_name, h.city, h.isp
        FROM user_ip_history h
        WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
        ORDER BY h.first_seen_at ASC LIMIT 1
    ) fh ON true
    LEFT JOIN LATERAL (
        SELECT h.ip, h.country_code, h.country_name, h.city, h.isp
        FROM user_ip_history h
        WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
        ORDER BY h.last_seen_at DESC LIMIT 1
    ) lh ON true
    LEFT JOIN LATERAL (
        SELECT le.ip FROM login_events le
        WHERE le.user_id = u.id AND NULLIF(trim(le.ip), '') IS NOT NULL
        ORDER BY le.created_at ASC LIMIT 1
    ) fl ON true
    LEFT JOIN LATERAL (
        SELECT le.ip FROM login_events le
        WHERE le.user_id = u.id AND NULLIF(trim(le.ip), '') IS NOT NULL
        ORDER BY le.created_at DESC LIMIT 1
    ) ll ON true
    LEFT JOIN LATERAL (
        SELECT gt.ip, gt.country_code, gt.country_name, gt.city, gt.isp
        FROM geo_traffic_log gt
        WHERE gt.user_id = u.id AND NULLIF(trim(gt.ip), '') IS NOT NULL
        ORDER BY gt.created_at DESC LIMIT 1
    ) gt_u ON true
    LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fh.ip, lh.ip, fl.ip, ll.ip, gt_u.ip)
    LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
    WHERE u.id = ANY(COALESCE(p_user_ids, ARRAY[]::uuid[]));
END;
$$;

CREATE OR REPLACE FUNCTION admin_user_geo_detail(p_admin_id uuid, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;

    RETURN (
        SELECT jsonb_build_object(
            'signup_ip', COALESCE(NULLIF(u.signup_ip, ''), fh.ip, fl.ip, gt_u.ip),
            'last_seen_ip', COALESCE(NULLIF(u.last_seen_ip, ''), lh.ip, ll.ip, gt_u.ip, fh.ip),
            'last_seen_at', COALESCE(u.last_seen_at, lh.last_seen_at, ll.created_at),
            'country_code', COALESCE(
                geo_normalize_country_code(u.signup_country_code),
                geo_normalize_country_code(g.country_code),
                geo_normalize_country_code(fh.country_code),
                geo_normalize_country_code(lh.country_code),
                geo_normalize_country_code(gt_u.country_code),
                geo_normalize_country_code(u.country)
            ),
            'country_name', COALESCE(
                NULLIF(u.signup_country, ''),
                g.country_name,
                fh.country_name,
                lh.country_name,
                gt_u.country_name,
                CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END
            ),
            'region', COALESCE(NULLIF(u.signup_region, ''), g.region, fh.region, lh.region, gt_u.region),
            'city', COALESCE(NULLIF(u.signup_city, ''), g.city, fh.city, lh.city, gt_u.city),
            'isp', COALESCE(g.isp, fh.isp, lh.isp, gt_u.isp),
            'preferred_language', COALESCE(NULLIF(u.preferred_language, ''), ns.language),
            'signup_user_agent', COALESCE(u.signup_user_agent, fh.last_user_agent),
            'source', ma.source,
            'medium', ma.medium,
            'campaign', ma.campaign,
            'landing_path', ma.landing_path,
            'referrer_host', ma.referrer_host,
            'ip_history', COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'ip', h.ip,
                    'country_code', COALESCE(geo_normalize_country_code(h.country_code), geo_normalize_country_code(hg.country_code)),
                    'country_name', COALESCE(h.country_name, hg.country_name),
                    'region', COALESCE(h.region, hg.region),
                    'city', COALESCE(h.city, hg.city),
                    'isp', COALESCE(h.isp, hg.isp),
                    'first_seen_at', h.first_seen_at,
                    'last_seen_at', h.last_seen_at,
                    'seen_count', h.seen_count,
                    'sources', COALESCE(h.sources, ARRAY[]::text[]),
                    'last_user_agent', h.last_user_agent,
                    'shared_accounts', COALESCE((
                        SELECT jsonb_agg(jsonb_build_object(
                            'user_id', ou.id,
                            'email', ou.email,
                            'status', ou.status
                        ) ORDER BY ou.created_at DESC)
                        FROM user_ip_history oh
                        JOIN users ou ON ou.id = oh.user_id
                        WHERE oh.ip = h.ip
                          AND oh.user_id <> p_user_id
                          AND ou.role <> 'admin'
                    ), '[]'::jsonb)
                ) ORDER BY h.last_seen_at DESC)
                FROM (
                    SELECT * FROM user_ip_history WHERE user_id = p_user_id ORDER BY last_seen_at DESC LIMIT 60
                ) h
                LEFT JOIN ip_geo_cache hg ON hg.ip = h.ip
            ), '[]'::jsonb),
            'login_geo', COALESCE((
                SELECT jsonb_object_agg(ip_item.ip, jsonb_build_object(
                    'country_code', geo_normalize_country_code(lg.country_code),
                    'country_name', lg.country_name,
                    'city', lg.city,
                    'isp', lg.isp
                ))
                FROM (
                    SELECT DISTINCT ip FROM (
                        SELECT ip FROM login_events WHERE user_id = p_user_id AND NULLIF(trim(ip), '') IS NOT NULL
                        UNION
                        SELECT ip FROM user_ip_history WHERE user_id = p_user_id AND NULLIF(trim(ip), '') IS NOT NULL
                    ) u_ips
                    LIMIT 60
                ) ip_item
                JOIN ip_geo_cache lg ON lg.ip = ip_item.ip
            ), '{}'::jsonb)
        )
        FROM users u
        LEFT JOIN LATERAL (
            SELECT h.ip, h.country_code, h.country_name, h.region, h.city, h.isp, h.last_user_agent
            FROM user_ip_history h
            WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
            ORDER BY h.first_seen_at ASC LIMIT 1
        ) fh ON true
        LEFT JOIN LATERAL (
            SELECT h.ip, h.country_code, h.country_name, h.region, h.city, h.isp, h.last_seen_at
            FROM user_ip_history h
            WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
            ORDER BY h.last_seen_at DESC LIMIT 1
        ) lh ON true
        LEFT JOIN LATERAL (
            SELECT le.ip FROM login_events le
            WHERE le.user_id = u.id AND NULLIF(trim(le.ip), '') IS NOT NULL
            ORDER BY le.created_at ASC LIMIT 1
        ) fl ON true
        LEFT JOIN LATERAL (
            SELECT le.ip, le.created_at FROM login_events le
            WHERE le.user_id = u.id AND NULLIF(trim(le.ip), '') IS NOT NULL
            ORDER BY le.created_at DESC LIMIT 1
        ) ll ON true
        LEFT JOIN LATERAL (
            SELECT gt.ip, gt.country_code, gt.country_name, gt.region, gt.city, gt.isp
            FROM geo_traffic_log gt
            WHERE gt.user_id = u.id AND NULLIF(trim(gt.ip), '') IS NOT NULL
            ORDER BY gt.created_at DESC LIMIT 1
        ) gt_u ON true
        LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fh.ip, lh.ip, fl.ip, ll.ip, gt_u.ip)
        LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
        LEFT JOIN LATERAL (
            SELECT s.language FROM newsletter_subscribers s
            WHERE lower(s.email) = lower(u.email)
            ORDER BY s.updated_at DESC LIMIT 1
        ) ns ON true
        WHERE u.id = p_user_id
    );
END;
$$;

-- 9) Proje bazlı trafik raporu (Admin & Müşteri)
CREATE OR REPLACE FUNCTION admin_deployment_traffic_report(
    p_admin_id uuid,
    p_days integer DEFAULT 30,
    p_deployment_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    win_days integer := greatest(1, least(COALESCE(p_days, 30), 365));
    since_day date := (NOW() - make_interval(days => win_days))::date;
    target_uuid text := NULL;
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;

    IF p_deployment_id IS NOT NULL THEN
        SELECT d.coolify_app_uuid INTO target_uuid FROM deployments d WHERE d.id = p_deployment_id LIMIT 1;
    END IF;

    RETURN (
        WITH app_daily AS (
            SELECT
                dt.coolify_app_uuid,
                SUM(dt.total_requests)::bigint AS total_requests,
                SUM(dt.status_2xx)::bigint AS status_2xx,
                SUM(dt.status_3xx)::bigint AS status_3xx,
                SUM(dt.status_4xx)::bigint AS status_4xx,
                SUM(dt.status_5xx)::bigint AS status_5xx,
                CASE WHEN SUM(dt.total_requests) > 0
                    THEN ROUND((SUM(dt.total_duration_ms)::numeric / SUM(dt.total_requests)::numeric), 1)
                    ELSE 0
                END AS avg_duration_ms,
                MAX(dt.last_request_at) AS last_request_at
            FROM deployment_traffic_daily dt
            WHERE dt.day >= since_day
              AND (target_uuid IS NULL OR dt.coolify_app_uuid = target_uuid)
            GROUP BY dt.coolify_app_uuid
        ),
        app_ip_agg AS (
            SELECT
                dti.coolify_app_uuid,
                dti.ip,
                SUM(dti.request_count)::bigint AS requests,
                SUM(dti.status_2xx)::bigint AS status_2xx,
                SUM(dti.status_3xx)::bigint AS status_3xx,
                SUM(dti.status_4xx)::bigint AS status_4xx,
                SUM(dti.status_5xx)::bigint AS status_5xx,
                MIN(dti.first_seen_at) AS first_seen_at,
                MAX(dti.last_seen_at) AS last_seen_at,
                MAX(dti.last_method) AS last_method,
                COALESCE(geo_normalize_country_code(g.country_code), '??') AS country_code,
                COALESCE(g.country_name, 'Bilinmiyor') AS country_name,
                COALESCE(g.city, 'Bilinmiyor') AS city,
                g.isp AS isp
            FROM deployment_traffic_ips dti
            LEFT JOIN ip_geo_cache g ON g.ip = dti.ip
            WHERE dti.day >= since_day
              AND (target_uuid IS NULL OR dti.coolify_app_uuid = target_uuid)
            GROUP BY dti.coolify_app_uuid, dti.ip, g.country_code, g.country_name, g.city, g.isp
        ),
        app_country_agg AS (
            SELECT
                aia.coolify_app_uuid,
                aia.country_code,
                MAX(aia.country_name) AS country_name,
                SUM(aia.requests)::bigint AS requests,
                COUNT(DISTINCT aia.ip)::integer AS unique_ips
            FROM app_ip_agg aia
            GROUP BY aia.coolify_app_uuid, aia.country_code
        ),
        projects AS (
            SELECT
                d.id AS deployment_id,
                d.name AS project_name,
                d.coolify_app_uuid,
                d.domain,
                d.custom_domain,
                d.status,
                d.user_id,
                u.email AS user_email,
                COALESCE(ad.total_requests, 0)::bigint AS total_requests,
                COALESCE((SELECT COUNT(DISTINCT aia.ip)::integer FROM app_ip_agg aia WHERE aia.coolify_app_uuid = d.coolify_app_uuid), 0) AS unique_ips,
                COALESCE(ad.status_2xx, 0)::bigint AS status_2xx,
                COALESCE(ad.status_3xx, 0)::bigint AS status_3xx,
                COALESCE(ad.status_4xx, 0)::bigint AS status_4xx,
                COALESCE(ad.status_5xx, 0)::bigint AS status_5xx,
                COALESCE(ad.avg_duration_ms, 0) AS avg_duration_ms,
                ad.last_request_at,
                COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                        'country_code', aca.country_code,
                        'country_name', aca.country_name,
                        'requests', aca.requests,
                        'unique_ips', aca.unique_ips
                    ) ORDER BY aca.requests DESC)
                    FROM (
                        SELECT * FROM app_country_agg aca2
                        WHERE aca2.coolify_app_uuid = d.coolify_app_uuid
                        ORDER BY aca2.requests DESC LIMIT 8
                    ) aca
                ), '[]'::jsonb) AS top_countries,
                COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                        'ip', aia.ip,
                        'country_code', aia.country_code,
                        'country_name', aia.country_name,
                        'city', aia.city,
                        'isp', aia.isp,
                        'requests', aia.requests,
                        'status_2xx', aia.status_2xx,
                        'status_4xx', aia.status_4xx,
                        'status_5xx', aia.status_5xx,
                        'first_seen_at', aia.first_seen_at,
                        'last_seen_at', aia.last_seen_at,
                        'last_method', aia.last_method
                    ) ORDER BY aia.requests DESC)
                    FROM (
                        SELECT * FROM app_ip_agg aia2
                        WHERE aia2.coolify_app_uuid = d.coolify_app_uuid
                        ORDER BY aia2.requests DESC, aia2.last_seen_at DESC LIMIT 25
                    ) aia
                ), '[]'::jsonb) AS top_visitors
            FROM deployments d
            JOIN users u ON u.id = d.user_id
            LEFT JOIN app_daily ad ON ad.coolify_app_uuid = d.coolify_app_uuid
            WHERE d.coolify_app_uuid IS NOT NULL
              AND (p_deployment_id IS NULL OR d.id = p_deployment_id)
              AND (u.role <> 'admin' OR p_deployment_id IS NOT NULL OR COALESCE(ad.total_requests, 0) > 0)
            ORDER BY COALESCE(ad.total_requests, 0) DESC, d.created_at DESC
            LIMIT 100
        )
        SELECT jsonb_build_object(
            'days', win_days,
            'projects', COALESCE((SELECT jsonb_agg(projects) FROM projects), '[]'::jsonb)
        )
    );
END;
$$;

CREATE OR REPLACE FUNCTION customer_deployment_traffic_report(
    p_user_id uuid,
    p_deployment_id uuid,
    p_days integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    win_days integer := greatest(1, least(COALESCE(p_days, 30), 90));
    since_day date := (NOW() - make_interval(days => win_days))::date;
    app_uuid text := NULL;
BEGIN
    SELECT d.coolify_app_uuid INTO app_uuid
    FROM deployments d
    WHERE d.id = p_deployment_id AND d.user_id = p_user_id
    LIMIT 1;

    IF app_uuid IS NULL THEN
        RETURN jsonb_build_object(
            'days', win_days,
            'total_requests', 0,
            'unique_ips', 0,
            'status_2xx', 0,
            'status_3xx', 0,
            'status_4xx', 0,
            'status_5xx', 0,
            'avg_duration_ms', 0,
            'last_request_at', NULL,
            'countries', '[]'::jsonb,
            'daily', '[]'::jsonb
        );
    END IF;

    RETURN (
        WITH daily_rows AS (
            SELECT
                dt.day,
                dt.total_requests,
                dt.status_2xx,
                dt.status_3xx,
                dt.status_4xx,
                dt.status_5xx,
                dt.total_duration_ms,
                dt.last_request_at
            FROM deployment_traffic_daily dt
            WHERE dt.coolify_app_uuid = app_uuid AND dt.day >= since_day
            ORDER BY dt.day DESC
        ),
        ip_rows AS (
            SELECT
                dti.ip,
                SUM(dti.request_count)::bigint AS requests,
                COALESCE(geo_normalize_country_code(g.country_code), '??') AS country_code,
                COALESCE(g.country_name, 'Bilinmiyor') AS country_name,
                COALESCE(g.city, 'Bilinmiyor') AS city
            FROM deployment_traffic_ips dti
            LEFT JOIN ip_geo_cache g ON g.ip = dti.ip
            WHERE dti.coolify_app_uuid = app_uuid AND dti.day >= since_day
            GROUP BY dti.ip, g.country_code, g.country_name, g.city
        ),
        by_country AS (
            SELECT
                ir.country_code,
                MAX(ir.country_name) AS country_name,
                SUM(ir.requests)::bigint AS requests,
                COUNT(DISTINCT ir.ip)::integer AS unique_ips
            FROM ip_rows ir
            GROUP BY ir.country_code
            ORDER BY requests DESC
            LIMIT 15
        )
        SELECT jsonb_build_object(
            'days', win_days,
            'total_requests', COALESCE((SELECT SUM(total_requests)::bigint FROM daily_rows), 0),
            'unique_ips', COALESCE((SELECT COUNT(DISTINCT ip)::integer FROM ip_rows), 0),
            'status_2xx', COALESCE((SELECT SUM(status_2xx)::bigint FROM daily_rows), 0),
            'status_3xx', COALESCE((SELECT SUM(status_3xx)::bigint FROM daily_rows), 0),
            'status_4xx', COALESCE((SELECT SUM(status_4xx)::bigint FROM daily_rows), 0),
            'status_5xx', COALESCE((SELECT SUM(status_5xx)::bigint FROM daily_rows), 0),
            'avg_duration_ms', COALESCE((
                SELECT CASE WHEN SUM(total_requests) > 0
                    THEN ROUND((SUM(total_duration_ms)::numeric / SUM(total_requests)::numeric), 1)
                    ELSE 0 END
                FROM daily_rows
            ), 0),
            'last_request_at', (SELECT MAX(last_request_at) FROM daily_rows),
            'countries', COALESCE((SELECT jsonb_agg(by_country) FROM by_country), '[]'::jsonb),
            'daily', COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'day', dr.day,
                    'requests', dr.total_requests,
                    'status_2xx', dr.status_2xx,
                    'status_4xx', dr.status_4xx,
                    'status_5xx', dr.status_5xx
                ) ORDER BY dr.day ASC)
                FROM daily_rows dr
            ), '[]'::jsonb)
        )
    );
END;
$$;

-- 10) admin_audience_report: user_ip_history / refresh_tokens üzerinden kullanıcıların IP ve konumunu çözer + proje trafiğini döner.
CREATE OR REPLACE FUNCTION admin_audience_report(p_admin_id uuid, p_days integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    win_days integer := greatest(1, least(COALESCE(p_days, 30), 365));
    since_ts timestamptz := NOW() - make_interval(days => win_days);
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;

    RETURN (
        WITH user_enriched AS (
            SELECT
                u.id,
                u.email,
                u.name,
                u.surname,
                u.status,
                u.email_verified,
                u.created_at,
                (SELECT count(*)::integer FROM services s WHERE s.user_id = u.id AND NOT COALESCE(s.is_sandbox, false)) AS service_count,
                (SELECT count(*)::integer FROM services s WHERE s.user_id = u.id AND s.status = 'ACTIVE' AND NOT COALESCE(s.is_sandbox, false)) AS active_services,
                COALESCE(NULLIF(u.signup_ip, ''), fh.ip, lh.ip, fl.ip, ll.ip, gt_u.ip) AS ip,
                COALESCE(
                    geo_normalize_country_code(u.signup_country_code),
                    geo_normalize_country_code(g.country_code),
                    geo_normalize_country_code(fh.country_code),
                    geo_normalize_country_code(lh.country_code),
                    geo_normalize_country_code(gt_u.country_code),
                    geo_normalize_country_code(u.country),
                    '??'
                ) AS country_code,
                COALESCE(
                    NULLIF(u.signup_country, ''),
                    g.country_name,
                    fh.country_name,
                    lh.country_name,
                    gt_u.country_name,
                    CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END,
                    'Bilinmiyor'
                ) AS country_name,
                COALESCE(NULLIF(u.signup_region, ''), g.region, fh.region, lh.region, gt_u.region) AS region,
                COALESCE(NULLIF(u.signup_city, ''), g.city, fh.city, lh.city, gt_u.city, NULLIF(trim(u.city), ''), 'Bilinmiyor') AS city,
                COALESCE(g.isp, fh.isp, lh.isp, gt_u.isp) AS isp,
                COALESCE(
                    NULLIF(u.preferred_language, ''),
                    ns.language,
                    CASE WHEN ma.landing_path ~ '^/(tr|en|zh|de|fr)(/|$)' THEN split_part(ltrim(ma.landing_path, '/'), '/', 1) END,
                    'unknown'
                ) AS preferred_language,
                COALESCE(NULLIF(ma.source, ''), 'direct') AS source,
                COALESCE(NULLIF(ma.medium, ''), 'none') AS medium,
                COALESCE(NULLIF(ma.campaign, ''), 'none') AS campaign,
                ma.landing_path,
                ma.referrer_host
            FROM users u
            LEFT JOIN LATERAL (
                SELECT h.ip, h.country_code, h.country_name, h.region, h.city, h.isp
                FROM user_ip_history h
                WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
                ORDER BY h.first_seen_at ASC LIMIT 1
            ) fh ON true
            LEFT JOIN LATERAL (
                SELECT h.ip, h.country_code, h.country_name, h.region, h.city, h.isp
                FROM user_ip_history h
                WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
                ORDER BY h.last_seen_at DESC LIMIT 1
            ) lh ON true
            LEFT JOIN LATERAL (
                SELECT le.ip FROM login_events le
                WHERE le.user_id = u.id AND NULLIF(trim(le.ip), '') IS NOT NULL
                ORDER BY le.created_at ASC LIMIT 1
            ) fl ON true
            LEFT JOIN LATERAL (
                SELECT le.ip FROM login_events le
                WHERE le.user_id = u.id AND NULLIF(trim(le.ip), '') IS NOT NULL
                ORDER BY le.created_at DESC LIMIT 1
            ) ll ON true
            LEFT JOIN LATERAL (
                SELECT gt.ip, gt.country_code, gt.country_name, gt.region, gt.city, gt.isp
                FROM geo_traffic_log gt
                WHERE gt.user_id = u.id AND NULLIF(trim(gt.ip), '') IS NOT NULL
                ORDER BY gt.created_at DESC LIMIT 1
            ) gt_u ON true
            LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fh.ip, lh.ip, fl.ip, ll.ip, gt_u.ip)
            LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
            LEFT JOIN LATERAL (
                SELECT s.language FROM newsletter_subscribers s
                WHERE lower(s.email) = lower(u.email)
                ORDER BY s.updated_at DESC LIMIT 1
            ) ns ON true
            WHERE u.role = 'user' AND u.email_verified IS TRUE AND u.status <> 'DELETED'
        ),
        traffic_win AS (
            SELECT
                gt.*,
                COALESCE(geo_normalize_country_code(gt.country_code), geo_normalize_country_code(g.country_code), '??') AS eff_cc,
                COALESCE(gt.country_name, g.country_name, 'Bilinmiyor') AS eff_cn,
                COALESCE(gt.region, g.region) AS eff_region,
                COALESCE(gt.city, g.city, 'Bilinmiyor') AS eff_city,
                COALESCE(gt.isp, g.isp) AS eff_isp
            FROM geo_traffic_log gt
            LEFT JOIN ip_geo_cache g ON g.ip = gt.ip
            WHERE gt.created_at >= since_ts
        ),
        req_by_cc AS (
            SELECT eff_cc AS country_code, count(*)::integer AS requests, count(DISTINCT ip)::integer AS unique_ips
            FROM traffic_win GROUP BY 1
        ),
        by_country AS (
            SELECT
                ue.country_code,
                MAX(ue.country_name) AS country_name,
                count(*)::integer AS users,
                count(*) FILTER (WHERE ue.email_verified)::integer AS verified,
                count(*) FILTER (WHERE ue.created_at >= since_ts)::integer AS recent_users,
                COALESCE(SUM(ue.active_services), 0)::integer AS active_services,
                COALESCE(MAX(rc.requests), 0)::integer AS requests
            FROM user_enriched ue
            LEFT JOIN req_by_cc rc ON rc.country_code = ue.country_code
            GROUP BY ue.country_code
            ORDER BY users DESC, requests DESC
            LIMIT 40
        ),
        by_language AS (
            SELECT
                ue.preferred_language AS language,
                count(*)::integer AS users,
                count(*) FILTER (WHERE ue.email_verified)::integer AS verified,
                COALESCE(SUM(ue.active_services), 0)::integer AS active_services
            FROM user_enriched ue
            GROUP BY 1
            ORDER BY users DESC
        ),
        req_by_city AS (
            SELECT eff_cc AS country_code, eff_city AS city, count(*)::integer AS requests
            FROM traffic_win GROUP BY 1, 2
        ),
        by_city AS (
            SELECT
                ue.country_code,
                MAX(ue.country_name) AS country_name,
                MAX(ue.region) AS region,
                ue.city,
                count(*)::integer AS users,
                COALESCE(SUM(ue.active_services), 0)::integer AS active_services,
                COALESCE(MAX(rc.requests), 0)::integer AS requests
            FROM user_enriched ue
            LEFT JOIN req_by_city rc ON rc.country_code = ue.country_code AND rc.city = ue.city
            GROUP BY ue.country_code, ue.city
            ORDER BY users DESC, requests DESC
            LIMIT 50
        ),
        by_source AS (
            SELECT
                ue.source,
                ue.medium,
                ue.campaign,
                COALESCE(ue.referrer_host, '') AS referrer_host,
                count(*)::integer AS users,
                count(*) FILTER (WHERE ue.email_verified)::integer AS verified,
                count(*) FILTER (WHERE ue.created_at >= since_ts)::integer AS recent_users,
                COALESCE(SUM(ue.active_services), 0)::integer AS active_services
            FROM user_enriched ue
            GROUP BY 1, 2, 3, 4
            ORDER BY users DESC
            LIMIT 40
        ),
        recent_regs AS (
            SELECT
                ue.id, ue.email, ue.name, ue.surname, ue.status, ue.email_verified,
                ue.created_at, ue.service_count, ue.active_services,
                ue.ip, ue.country_code, ue.country_name, ue.region, ue.city, ue.isp,
                ue.preferred_language,
                ue.source, ue.medium, ue.campaign, ue.landing_path, ue.referrer_host
            FROM user_enriched ue
            ORDER BY ue.created_at DESC
            LIMIT 60
        ),
        recent_reqs AS (
            SELECT
                tw.id, tw.created_at, tw.method, tw.path, tw.status_code,
                tw.ip, tw.eff_cc AS country_code, tw.eff_cn AS country_name,
                tw.eff_city AS city, tw.eff_isp AS isp,
                tw.referrer_host, tw.user_agent, u.email AS user_email, tw.user_id
            FROM traffic_win tw
            LEFT JOIN users u ON u.id = tw.user_id
            ORDER BY tw.created_at DESC
            LIMIT 60
        )
        SELECT jsonb_build_object(
            'days', win_days,
            'summary', jsonb_build_object(
                'totalUsers', (SELECT count(*)::integer FROM user_enriched),
                'verifiedUsers', (SELECT count(*) FILTER (WHERE email_verified)::integer FROM user_enriched),
                'recentUsers', (SELECT count(*) FILTER (WHERE created_at >= since_ts)::integer FROM user_enriched),
                'activeServices', (SELECT COALESCE(SUM(active_services), 0)::integer FROM user_enriched),
                'uniqueCountries', (SELECT count(DISTINCT country_code) FILTER (WHERE country_code <> '??')::integer FROM user_enriched),
                'unknownCountryUsers', (SELECT count(*) FILTER (WHERE country_code = '??')::integer FROM user_enriched),
                'uniqueCities', (SELECT count(DISTINCT city) FILTER (WHERE city <> 'Bilinmiyor')::integer FROM user_enriched),
                'uniqueIpsWindow', (SELECT count(DISTINCT ip)::integer FROM traffic_win),
                'requestsWindow', (SELECT count(*)::integer FROM traffic_win)
            ),
            'byCountry', COALESCE((SELECT jsonb_agg(by_country) FROM by_country), '[]'::jsonb),
            'byLanguage', COALESCE((SELECT jsonb_agg(by_language) FROM by_language), '[]'::jsonb),
            'byCity', COALESCE((SELECT jsonb_agg(by_city) FROM by_city), '[]'::jsonb),
            'bySource', COALESCE((SELECT jsonb_agg(by_source) FROM by_source), '[]'::jsonb),
            'recentRegistrations', COALESCE((SELECT jsonb_agg(recent_regs) FROM recent_regs), '[]'::jsonb),
            'recentRequests', COALESCE((SELECT jsonb_agg(recent_reqs) FROM recent_reqs), '[]'::jsonb),
            'projectTraffic', COALESCE((SELECT (admin_deployment_traffic_report(p_admin_id, win_days, NULL))->'projects'), '[]'::jsonb)
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION edge_traffic_get_checkpoints() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION edge_traffic_get_checkpoints() TO hosting_app;

REVOKE ALL ON FUNCTION ingest_deployment_edge_traffic(jsonb, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ingest_deployment_edge_traffic(jsonb, jsonb, jsonb) TO hosting_app;

REVOKE ALL ON FUNCTION admin_deployment_traffic_report(uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_deployment_traffic_report(uuid, integer, uuid) TO hosting_app;

REVOKE ALL ON FUNCTION customer_deployment_traffic_report(uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_deployment_traffic_report(uuid, uuid, integer) TO hosting_app;

-- 11) auth_find_by_email: OTP doğrulama sonrası yönetici bildirim e-postasının kullanıcının nereden geldiğini
-- (ülke, şehir, IP, İSS, dil, kaynak/referrer/landing_path) doğrudan göstermesi için zenginleştirilmiş çıktı.
DROP FUNCTION IF EXISTS auth_find_by_email(text);
CREATE FUNCTION auth_find_by_email(p_email text)
RETURNS TABLE (
    id uuid,
    email text,
    password text,
    name text,
    surname text,
    phone text,
    role text,
    status text,
    created_at timestamptz,
    signup_ip text,
    signup_country_code text,
    signup_country text,
    signup_city text,
    signup_isp text,
    preferred_language text,
    source text,
    medium text,
    campaign text,
    referrer_host text,
    landing_path text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT
        u.id,
        u.email::text,
        u.password::text,
        u.name::text,
        u.surname::text,
        u.phone::text,
        u.role::text,
        u.status::text,
        u.created_at,
        COALESCE(NULLIF(u.signup_ip, ''), fh.ip, u.last_seen_ip)::text AS signup_ip,
        COALESCE(
            geo_normalize_country_code(u.signup_country_code),
            geo_normalize_country_code(g.country_code),
            geo_normalize_country_code(fh.country_code),
            geo_normalize_country_code(u.country)
        )::text AS signup_country_code,
        COALESCE(
            NULLIF(u.signup_country, ''),
            g.country_name,
            fh.country_name,
            CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END
        )::text AS signup_country,
        COALESCE(NULLIF(u.signup_city, ''), g.city, fh.city, NULLIF(trim(u.city), ''))::text AS signup_city,
        COALESCE(g.isp, fh.isp)::text AS signup_isp,
        COALESCE(
            NULLIF(u.preferred_language, ''),
            CASE WHEN ma.landing_path ~ '^/(tr|en|zh|de|fr)(/|$)' THEN split_part(ltrim(ma.landing_path, '/'), '/', 1) END
        )::text AS preferred_language,
        COALESCE(NULLIF(ma.source, ''), 'direct')::text AS source,
        COALESCE(NULLIF(ma.medium, ''), 'none')::text AS medium,
        COALESCE(NULLIF(ma.campaign, ''), 'none')::text AS campaign,
        ma.referrer_host::text AS referrer_host,
        ma.landing_path::text AS landing_path
    FROM users u
    LEFT JOIN LATERAL (
        SELECT h.ip, h.country_code, h.country_name, h.city, h.isp
        FROM user_ip_history h
        WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
        ORDER BY h.first_seen_at ASC LIMIT 1
    ) fh ON true
    LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fh.ip, u.last_seen_ip)
    LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
    WHERE lower(u.email) = lower(p_email)
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION auth_find_by_email(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_by_email(text) TO hosting_app;


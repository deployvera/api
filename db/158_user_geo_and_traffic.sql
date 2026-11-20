-- 158 — Kullanıcı kayıt/giriş coğrafyası (ülke/şehir/ISP), edinim kaynağı ve istek trafik günlüğü.

CREATE TABLE IF NOT EXISTS ip_geo_cache (
    ip TEXT PRIMARY KEY,
    country_code TEXT,
    country_name TEXT,
    region TEXT,
    city TEXT,
    isp TEXT,
    org TEXT,
    timezone TEXT,
    resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS signup_ip TEXT,
    ADD COLUMN IF NOT EXISTS signup_country_code TEXT,
    ADD COLUMN IF NOT EXISTS signup_country TEXT,
    ADD COLUMN IF NOT EXISTS signup_region TEXT,
    ADD COLUMN IF NOT EXISTS signup_city TEXT,
    ADD COLUMN IF NOT EXISTS signup_user_agent TEXT,
    ADD COLUMN IF NOT EXISTS last_seen_ip TEXT,
    ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

ALTER TABLE marketing_attributions
    ADD COLUMN IF NOT EXISTS referrer_host TEXT;

CREATE TABLE IF NOT EXISTS geo_traffic_log (
    id BIGSERIAL PRIMARY KEY,
    ip TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    status_code SMALLINT,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    country_code TEXT,
    country_name TEXT,
    region TEXT,
    city TEXT,
    isp TEXT,
    referrer_host TEXT,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS geo_traffic_log_created_idx ON geo_traffic_log (created_at DESC);
CREATE INDEX IF NOT EXISTS geo_traffic_log_country_idx ON geo_traffic_log (country_code, created_at DESC);
CREATE INDEX IF NOT EXISTS geo_traffic_log_user_idx ON geo_traffic_log (user_id, created_at DESC);

ALTER TABLE ip_geo_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE geo_traffic_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ip_geo_cache, geo_traffic_log FROM PUBLIC;

-- Mevcut kullanıcıların kayıt IP'sini varsa ilk giriş olayından geriye dönük doldur.
UPDATE users u
SET signup_ip = first_login.ip,
    last_seen_ip = COALESCE(u.last_seen_ip, latest_login.ip),
    last_seen_at = COALESCE(u.last_seen_at, latest_login.created_at)
FROM (
    SELECT DISTINCT ON (user_id) user_id, ip
    FROM login_events
    WHERE user_id IS NOT NULL AND NULLIF(trim(ip), '') IS NOT NULL
    ORDER BY user_id, created_at ASC
) first_login
LEFT JOIN (
    SELECT DISTINCT ON (user_id) user_id, ip, created_at
    FROM login_events
    WHERE user_id IS NOT NULL AND NULLIF(trim(ip), '') IS NOT NULL
    ORDER BY user_id, created_at DESC
) latest_login ON latest_login.user_id = first_login.user_id
WHERE u.id = first_login.user_id
  AND u.signup_ip IS NULL;

CREATE OR REPLACE FUNCTION geo_record_user_signup(
    p_user_id uuid,
    p_ip text,
    p_user_agent text DEFAULT NULL,
    p_country_code text DEFAULT NULL,
    p_country_name text DEFAULT NULL,
    p_region text DEFAULT NULL,
    p_city text DEFAULT NULL,
    p_referrer_host text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;

    UPDATE users
    SET signup_ip = COALESCE(NULLIF(trim(p_ip), ''), signup_ip),
        signup_user_agent = COALESCE(NULLIF(left(trim(p_user_agent), 500), ''), signup_user_agent),
        signup_country_code = COALESCE(NULLIF(upper(left(trim(p_country_code), 8)), ''), signup_country_code),
        signup_country = COALESCE(NULLIF(left(trim(p_country_name), 120), ''), signup_country),
        signup_region = COALESCE(NULLIF(left(trim(p_region), 120), ''), signup_region),
        signup_city = COALESCE(NULLIF(left(trim(p_city), 120), ''), signup_city),
        last_seen_ip = COALESCE(NULLIF(trim(p_ip), ''), last_seen_ip),
        last_seen_at = NOW()
    WHERE id = p_user_id;

    IF NULLIF(trim(COALESCE(p_referrer_host, '')), '') IS NOT NULL THEN
        INSERT INTO marketing_attributions (user_id, referrer_host)
        VALUES (p_user_id, left(trim(p_referrer_host), 200))
        ON CONFLICT (user_id) DO UPDATE
            SET referrer_host = COALESCE(marketing_attributions.referrer_host, EXCLUDED.referrer_host);
    END IF;
END;
$$;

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
    cc text := NULLIF(upper(left(trim(COALESCE(p_country_code, '')), 8)), '');
    cn text := NULLIF(left(trim(COALESCE(p_country_name, '')), 120), '');
    rg text := NULLIF(left(trim(COALESCE(p_region, '')), 120), '');
    ct text := NULLIF(left(trim(COALESCE(p_city, '')), 120), '');
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    IF clean_ip IS NULL THEN RETURN; END IF;

    INSERT INTO ip_geo_cache (ip, country_code, country_name, region, city, isp, org, timezone, resolved_at)
    VALUES (
        clean_ip, cc, cn, rg, ct,
        NULLIF(left(trim(COALESCE(p_isp, '')), 160), ''),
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
        WHERE signup_ip = clean_ip
          AND (signup_country_code IS NULL OR signup_city IS NULL);

        UPDATE geo_traffic_log
        SET country_code = COALESCE(NULLIF(country_code, ''), cc),
            country_name = COALESCE(NULLIF(country_name, ''), cn),
            region = COALESCE(NULLIF(region, ''), rg),
            city = COALESCE(NULLIF(city, ''), ct),
            isp = COALESCE(NULLIF(isp, ''), NULLIF(left(trim(COALESCE(p_isp, '')), 160), ''))
        WHERE ip = clean_ip
          AND (country_code IS NULL OR city IS NULL);
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION geo_record_traffic_hit(
    p_ip text,
    p_method text,
    p_path text,
    p_status_code smallint,
    p_user_id uuid DEFAULT NULL,
    p_country_code text DEFAULT NULL,
    p_country_name text DEFAULT NULL,
    p_region text DEFAULT NULL,
    p_city text DEFAULT NULL,
    p_isp text DEFAULT NULL,
    p_referrer_host text DEFAULT NULL,
    p_user_agent text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_ip text := COALESCE(NULLIF(left(trim(COALESCE(p_ip, '')), 80), ''), 'unknown');
    cached_row ip_geo_cache;
    inserted_id bigint;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;

    SELECT * INTO cached_row FROM ip_geo_cache WHERE ip = clean_ip LIMIT 1;

    INSERT INTO geo_traffic_log (
        ip, method, path, status_code, user_id,
        country_code, country_name, region, city, isp,
        referrer_host, user_agent
    ) VALUES (
        clean_ip,
        left(upper(COALESCE(p_method, 'GET')), 12),
        left(COALESCE(p_path, '/'), 260),
        p_status_code,
        p_user_id,
        COALESCE(NULLIF(upper(left(trim(COALESCE(p_country_code, '')), 8)), ''), cached_row.country_code),
        COALESCE(NULLIF(left(trim(COALESCE(p_country_name, '')), 120), ''), cached_row.country_name),
        COALESCE(NULLIF(left(trim(COALESCE(p_region, '')), 120), ''), cached_row.region),
        COALESCE(NULLIF(left(trim(COALESCE(p_city, '')), 120), ''), cached_row.city),
        COALESCE(NULLIF(left(trim(COALESCE(p_isp, '')), 160), ''), cached_row.isp),
        NULLIF(left(trim(COALESCE(p_referrer_host, '')), 200), ''),
        NULLIF(left(trim(COALESCE(p_user_agent, '')), 300), '')
    ) RETURNING id INTO inserted_id;

    IF p_user_id IS NOT NULL THEN
        UPDATE users
        SET last_seen_ip = clean_ip,
            last_seen_at = NOW()
        WHERE id = p_user_id;
    END IF;

    IF inserted_id % 250 = 0 THEN
        DELETE FROM geo_traffic_log WHERE created_at < NOW() - INTERVAL '30 days';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION geo_list_unresolved_ips(p_limit integer DEFAULT 40)
RETURNS TABLE(ip text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH candidates AS (
        SELECT u.signup_ip AS ip, u.created_at AS ts FROM users u
        WHERE u.signup_ip IS NOT NULL AND u.role <> 'admin'
        UNION ALL
        SELECT le.ip AS ip, le.created_at AS ts FROM login_events le
        WHERE le.ip IS NOT NULL
        UNION ALL
        SELECT gt.ip AS ip, gt.created_at AS ts FROM geo_traffic_log gt
        WHERE gt.ip IS NOT NULL
    )
    SELECT c.ip
    FROM candidates c
    LEFT JOIN ip_geo_cache g ON g.ip = c.ip
    WHERE g.ip IS NULL
      AND c.ip NOT IN ('unknown', '127.0.0.1', '::1')
    GROUP BY c.ip
    ORDER BY MAX(c.ts) DESC
    LIMIT greatest(1, least(p_limit, 100));
$$;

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
        COALESCE(NULLIF(u.signup_ip, ''), fl.ip) AS signup_ip,
        COALESCE(NULLIF(u.signup_country_code, ''), g.country_code, NULLIF(upper(left(trim(u.country), 8)), '')) AS country_code,
        COALESCE(NULLIF(u.signup_country, ''), g.country_name, NULLIF(trim(u.country), '')) AS country_name,
        COALESCE(NULLIF(u.signup_city, ''), g.city, NULLIF(trim(u.city), '')) AS city,
        g.isp AS isp,
        ma.source::text AS source,
        ma.medium::text AS medium,
        ma.referrer_host::text AS referrer_host,
        COALESCE(NULLIF(u.last_seen_ip, ''), ll.ip) AS last_seen_ip
    FROM users u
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
    LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip)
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
            'signup_ip', COALESCE(NULLIF(u.signup_ip, ''), fl.ip),
            'last_seen_ip', COALESCE(NULLIF(u.last_seen_ip, ''), ll.ip),
            'last_seen_at', COALESCE(u.last_seen_at, ll.created_at),
            'country_code', COALESCE(NULLIF(u.signup_country_code, ''), g.country_code),
            'country_name', COALESCE(NULLIF(u.signup_country, ''), g.country_name),
            'region', COALESCE(NULLIF(u.signup_region, ''), g.region),
            'city', COALESCE(NULLIF(u.signup_city, ''), g.city),
            'isp', g.isp,
            'signup_user_agent', u.signup_user_agent,
            'source', ma.source,
            'medium', ma.medium,
            'campaign', ma.campaign,
            'landing_path', ma.landing_path,
            'referrer_host', ma.referrer_host,
            'login_geo', COALESCE((
                SELECT jsonb_object_agg(le.ip, jsonb_build_object(
                    'country_code', lg.country_code,
                    'country_name', lg.country_name,
                    'city', lg.city,
                    'isp', lg.isp
                ))
                FROM (
                    SELECT DISTINCT ip FROM login_events
                    WHERE user_id = p_user_id AND NULLIF(trim(ip), '') IS NOT NULL
                    LIMIT 50
                ) le
                JOIN ip_geo_cache lg ON lg.ip = le.ip
            ), '{}'::jsonb)
        )
        FROM users u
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
        LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip)
        LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
        WHERE u.id = p_user_id
    );
END;
$$;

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
                (SELECT count(*)::integer FROM services s WHERE s.user_id = u.id) AS service_count,
                (SELECT count(*)::integer FROM services s WHERE s.user_id = u.id AND s.status = 'ACTIVE') AS active_services,
                COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip) AS ip,
                COALESCE(NULLIF(u.signup_country_code, ''), g.country_code, NULLIF(upper(left(trim(u.country), 8)), ''), '??') AS country_code,
                COALESCE(NULLIF(u.signup_country, ''), g.country_name, NULLIF(trim(u.country), ''), 'Bilinmiyor') AS country_name,
                COALESCE(NULLIF(u.signup_region, ''), g.region) AS region,
                COALESCE(NULLIF(u.signup_city, ''), g.city, NULLIF(trim(u.city), ''), 'Bilinmiyor') AS city,
                g.isp AS isp,
                COALESCE(NULLIF(ma.source, ''), 'direct') AS source,
                COALESCE(NULLIF(ma.medium, ''), 'none') AS medium,
                COALESCE(NULLIF(ma.campaign, ''), 'none') AS campaign,
                ma.landing_path,
                ma.referrer_host
            FROM users u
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
            LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip)
            LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
            WHERE u.role <> 'admin' AND u.status <> 'DELETED'
        ),
        traffic_win AS (
            SELECT
                gt.*,
                COALESCE(gt.country_code, g.country_code, '??') AS eff_cc,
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
                'uniqueCities', (SELECT count(DISTINCT city) FILTER (WHERE city <> 'Bilinmiyor')::integer FROM user_enriched),
                'uniqueIpsWindow', (SELECT count(DISTINCT ip)::integer FROM traffic_win),
                'requestsWindow', (SELECT count(*)::integer FROM traffic_win)
            ),
            'byCountry', COALESCE((SELECT jsonb_agg(by_country) FROM by_country), '[]'::jsonb),
            'byCity', COALESCE((SELECT jsonb_agg(by_city) FROM by_city), '[]'::jsonb),
            'bySource', COALESCE((SELECT jsonb_agg(by_source) FROM by_source), '[]'::jsonb),
            'recentRegistrations', COALESCE((SELECT jsonb_agg(recent_regs) FROM recent_regs), '[]'::jsonb),
            'recentRequests', COALESCE((SELECT jsonb_agg(recent_reqs) FROM recent_reqs), '[]'::jsonb)
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION geo_record_user_signup(uuid, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION geo_upsert_ip_cache(text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION geo_record_traffic_hit(text, text, text, smallint, uuid, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION geo_list_unresolved_ips(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_users_geo_map(uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_user_geo_detail(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_audience_report(uuid, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION geo_record_user_signup(uuid, text, text, text, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION geo_upsert_ip_cache(text, text, text, text, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION geo_record_traffic_hit(text, text, text, smallint, uuid, text, text, text, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION geo_list_unresolved_ips(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_users_geo_map(uuid, uuid[]) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_user_geo_detail(uuid, uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_audience_report(uuid, integer) TO hosting_app;

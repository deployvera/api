-- 161 — Geo-IP önbellek okuma izni, ülke kodu normalizasyonu (TR/TÜRKIYE), çoklu IP geri dönüşü ve dil dağılımı (Çince vb. dahil).

UPDATE users
SET signup_country_code = 'TR',
    signup_country = COALESCE(NULLIF(signup_country, ''), 'Türkiye')
WHERE upper(trim(COALESCE(signup_country_code, ''))) IN ('TURKEY', 'TURKIYE', 'TÜRKIYE', 'TÜRKİYE');

UPDATE users
SET signup_country_code = 'TR'
WHERE signup_country_code IS NULL
  AND upper(trim(COALESCE(country, ''))) IN ('TR', 'TURKEY', 'TURKIYE', 'TÜRKIYE', 'TÜRKİYE');

CREATE OR REPLACE FUNCTION geo_normalize_country_code(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_raw IS NULL OR trim(p_raw) = '' THEN NULL
        WHEN upper(trim(p_raw)) IN ('TR', 'TURKEY', 'TURKIYE', 'TÜRKIYE', 'TÜRKİYE') THEN 'TR'
        WHEN upper(trim(p_raw)) ~ '^[A-Z]{2}$' THEN upper(trim(p_raw))
        ELSE NULLIF(upper(left(regexp_replace(trim(p_raw), '[^A-Za-z]', '', 'g'), 2)), '')
    END;
$$;

CREATE OR REPLACE FUNCTION geo_lookup_ip_cache(p_ip text)
RETURNS TABLE (
    country_code text,
    country_name text,
    region text,
    city text,
    isp text,
    org text,
    timezone text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        geo_normalize_country_code(g.country_code),
        g.country_name,
        g.region,
        g.city,
        g.isp,
        g.org,
        g.timezone
    FROM ip_geo_cache g
    WHERE g.ip = p_ip
    LIMIT 1;
$$;

DROP FUNCTION IF EXISTS geo_list_unresolved_ips(integer);
CREATE FUNCTION geo_list_unresolved_ips(p_limit integer DEFAULT 40)
RETURNS TABLE(ip text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH candidates AS (
        SELECT u.signup_ip AS ip, 1 AS prio, u.created_at AS ts
        FROM users u
        WHERE u.signup_ip IS NOT NULL AND u.role <> 'admin'
        UNION ALL
        SELECT le.ip AS ip, 1 AS prio, le.created_at AS ts
        FROM login_events le
        WHERE le.ip IS NOT NULL
        UNION ALL
        SELECT gt.ip AS ip, CASE WHEN gt.user_id IS NOT NULL THEN 2 ELSE 3 END AS prio, gt.created_at AS ts
        FROM geo_traffic_log gt
        WHERE gt.ip IS NOT NULL
    )
    SELECT c.ip
    FROM candidates c
    LEFT JOIN ip_geo_cache g ON g.ip = c.ip
    WHERE g.ip IS NULL
      AND c.ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0')
      AND c.ip !~ '^(10\.|127\.|192\.168\.|0\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.|fe80:|fc00:|fd00:)'
      AND c.ip ~ '^[0-9a-fA-F:.]+$'
    GROUP BY c.ip
    ORDER BY MIN(c.prio) ASC, MAX(c.ts) DESC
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
        COALESCE(NULLIF(u.signup_ip, ''), fl.ip, gt_u.ip) AS signup_ip,
        COALESCE(
            geo_normalize_country_code(u.signup_country_code),
            geo_normalize_country_code(g.country_code),
            geo_normalize_country_code(gt_u.country_code),
            geo_normalize_country_code(u.country)
        ) AS country_code,
        COALESCE(
            NULLIF(u.signup_country, ''),
            g.country_name,
            gt_u.country_name,
            CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END
        ) AS country_name,
        COALESCE(NULLIF(u.signup_city, ''), g.city, gt_u.city, NULLIF(trim(u.city), '')) AS city,
        COALESCE(g.isp, gt_u.isp) AS isp,
        ma.source::text AS source,
        ma.medium::text AS medium,
        ma.referrer_host::text AS referrer_host,
        COALESCE(NULLIF(u.last_seen_ip, ''), ll.ip, gt_u.ip) AS last_seen_ip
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
    LEFT JOIN LATERAL (
        SELECT gt.ip, gt.country_code, gt.country_name, gt.city, gt.isp
        FROM geo_traffic_log gt
        WHERE gt.user_id = u.id AND NULLIF(trim(gt.ip), '') IS NOT NULL
        ORDER BY gt.created_at DESC LIMIT 1
    ) gt_u ON true
    LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip, gt_u.ip)
    LEFT JOIN marketing_attributions ma ON ma.user_id = u.id
    WHERE u.id = ANY(COALESCE(p_user_ids, ARRAY[]::uuid[]));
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
                (SELECT count(*)::integer FROM services s WHERE s.user_id = u.id AND NOT COALESCE(s.is_sandbox, false)) AS service_count,
                (SELECT count(*)::integer FROM services s WHERE s.user_id = u.id AND s.status = 'ACTIVE' AND NOT COALESCE(s.is_sandbox, false)) AS active_services,
                COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip, gt_u.ip) AS ip,
                COALESCE(
                    geo_normalize_country_code(u.signup_country_code),
                    geo_normalize_country_code(g.country_code),
                    geo_normalize_country_code(gt_u.country_code),
                    geo_normalize_country_code(u.country),
                    '??'
                ) AS country_code,
                COALESCE(
                    NULLIF(u.signup_country, ''),
                    g.country_name,
                    gt_u.country_name,
                    CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END,
                    'Bilinmiyor'
                ) AS country_name,
                COALESCE(NULLIF(u.signup_region, ''), g.region, gt_u.region) AS region,
                COALESCE(NULLIF(u.signup_city, ''), g.city, gt_u.city, NULLIF(trim(u.city), ''), 'Bilinmiyor') AS city,
                COALESCE(g.isp, gt_u.isp) AS isp,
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
            LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip, gt_u.ip)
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
                'uniqueCities', (SELECT count(DISTINCT city) FILTER (WHERE city <> 'Bilinmiyor')::integer FROM user_enriched),
                'uniqueIpsWindow', (SELECT count(DISTINCT ip)::integer FROM traffic_win),
                'requestsWindow', (SELECT count(*)::integer FROM traffic_win)
            ),
            'byCountry', COALESCE((SELECT jsonb_agg(by_country) FROM by_country), '[]'::jsonb),
            'byLanguage', COALESCE((SELECT jsonb_agg(by_language) FROM by_language), '[]'::jsonb),
            'byCity', COALESCE((SELECT jsonb_agg(by_city) FROM by_city), '[]'::jsonb),
            'bySource', COALESCE((SELECT jsonb_agg(by_source) FROM by_source), '[]'::jsonb),
            'recentRegistrations', COALESCE((SELECT jsonb_agg(recent_regs) FROM recent_regs), '[]'::jsonb),
            'recentRequests', COALESCE((SELECT jsonb_agg(recent_reqs) FROM recent_reqs), '[]'::jsonb)
        )
    );
END;
$$;

-- Kalıcı geçmiş IP ve konum tablosu (geo_traffic_log 30 günde budansa bile hesap bazlı geçmiş korunur).
CREATE TABLE IF NOT EXISTS user_ip_history (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip text NOT NULL,
    country_code text,
    country_name text,
    region text,
    city text,
    isp text,
    first_seen_at timestamptz NOT NULL DEFAULT NOW(),
    last_seen_at timestamptz NOT NULL DEFAULT NOW(),
    seen_count integer NOT NULL DEFAULT 1,
    PRIMARY KEY (user_id, ip)
);

CREATE INDEX IF NOT EXISTS user_ip_history_last_seen_idx ON user_ip_history (user_id, last_seen_at DESC);
ALTER TABLE user_ip_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE user_ip_history FROM PUBLIC;

-- Mevcut kullanıcı kayıt, giriş ve trafik IP geçmişini doldur.
INSERT INTO user_ip_history (user_id, ip, country_code, country_name, region, city, isp, first_seen_at, last_seen_at, seen_count)
SELECT
    src.user_id,
    src.ip,
    MAX(src.cc),
    MAX(src.cn),
    MAX(src.rg),
    MAX(src.ct),
    MAX(src.isp),
    MIN(src.ts),
    MAX(src.ts),
    COUNT(*)::integer
FROM (
    SELECT
        u.id AS user_id,
        u.signup_ip AS ip,
        geo_normalize_country_code(COALESCE(NULLIF(u.signup_country_code, ''), g.country_code)) AS cc,
        COALESCE(NULLIF(u.signup_country, ''), g.country_name) AS cn,
        COALESCE(NULLIF(u.signup_region, ''), g.region) AS rg,
        COALESCE(NULLIF(u.signup_city, ''), g.city) AS ct,
        g.isp AS isp,
        u.created_at AS ts
    FROM users u
    LEFT JOIN ip_geo_cache g ON g.ip = u.signup_ip
    WHERE NULLIF(trim(COALESCE(u.signup_ip, '')), '') IS NOT NULL
    UNION ALL
    SELECT
        le.user_id,
        le.ip,
        geo_normalize_country_code(g.country_code) AS cc,
        g.country_name AS cn,
        g.region AS rg,
        g.city AS ct,
        g.isp AS isp,
        le.created_at AS ts
    FROM login_events le
    LEFT JOIN ip_geo_cache g ON g.ip = le.ip
    WHERE le.user_id IS NOT NULL AND NULLIF(trim(COALESCE(le.ip, '')), '') IS NOT NULL
    UNION ALL
    SELECT
        gt.user_id,
        gt.ip,
        geo_normalize_country_code(COALESCE(gt.country_code, g.country_code)) AS cc,
        COALESCE(gt.country_name, g.country_name) AS cn,
        COALESCE(gt.region, g.region) AS rg,
        COALESCE(gt.city, g.city) AS ct,
        COALESCE(gt.isp, g.isp) AS isp,
        gt.created_at AS ts
    FROM geo_traffic_log gt
    LEFT JOIN ip_geo_cache g ON g.ip = gt.ip
    WHERE gt.user_id IS NOT NULL AND NULLIF(trim(COALESCE(gt.ip, '')), '') IS NOT NULL
) src
WHERE src.ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0')
GROUP BY src.user_id, src.ip
ON CONFLICT (user_id, ip) DO UPDATE
    SET country_code = COALESCE(user_ip_history.country_code, EXCLUDED.country_code),
        country_name = COALESCE(user_ip_history.country_name, EXCLUDED.country_name),
        region = COALESCE(user_ip_history.region, EXCLUDED.region),
        city = COALESCE(user_ip_history.city, EXCLUDED.city),
        isp = COALESCE(user_ip_history.isp, EXCLUDED.isp),
        first_seen_at = LEAST(user_ip_history.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at = GREATEST(user_ip_history.last_seen_at, EXCLUDED.last_seen_at);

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
DECLARE
    clean_ip text := NULLIF(left(trim(COALESCE(p_ip, '')), 80), '');
    cc text := geo_normalize_country_code(p_country_code);
    cn text := NULLIF(left(trim(COALESCE(p_country_name, '')), 120), '');
    rg text := NULLIF(left(trim(COALESCE(p_region, '')), 120), '');
    ct text := NULLIF(left(trim(COALESCE(p_city, '')), 120), '');
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;

    UPDATE users
    SET signup_ip = COALESCE(clean_ip, signup_ip),
        signup_user_agent = COALESCE(NULLIF(left(trim(p_user_agent), 500), ''), signup_user_agent),
        signup_country_code = COALESCE(cc, signup_country_code),
        signup_country = COALESCE(cn, signup_country),
        signup_region = COALESCE(rg, signup_region),
        signup_city = COALESCE(ct, signup_city),
        last_seen_ip = COALESCE(clean_ip, last_seen_ip),
        last_seen_at = NOW()
    WHERE id = p_user_id;

    IF clean_ip IS NOT NULL AND clean_ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0') THEN
        INSERT INTO user_ip_history (user_id, ip, country_code, country_name, region, city)
        VALUES (p_user_id, clean_ip, cc, cn, rg, ct)
        ON CONFLICT (user_id, ip) DO UPDATE
            SET country_code = COALESCE(EXCLUDED.country_code, user_ip_history.country_code),
                country_name = COALESCE(EXCLUDED.country_name, user_ip_history.country_name),
                region = COALESCE(EXCLUDED.region, user_ip_history.region),
                city = COALESCE(EXCLUDED.city, user_ip_history.city),
                last_seen_at = NOW(),
                seen_count = user_ip_history.seen_count + 1;
    END IF;

    IF NULLIF(trim(COALESCE(p_referrer_host, '')), '') IS NOT NULL THEN
        INSERT INTO marketing_attributions (user_id, referrer_host)
        VALUES (p_user_id, left(trim(p_referrer_host), 200))
        ON CONFLICT (user_id) DO UPDATE
            SET referrer_host = COALESCE(marketing_attributions.referrer_host, EXCLUDED.referrer_host);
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
    eff_cc text;
    eff_cn text;
    eff_rg text;
    eff_ct text;
    eff_isp text;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;

    SELECT * INTO cached_row FROM ip_geo_cache WHERE ip = clean_ip LIMIT 1;
    eff_cc := COALESCE(geo_normalize_country_code(p_country_code), geo_normalize_country_code(cached_row.country_code));
    eff_cn := COALESCE(NULLIF(left(trim(COALESCE(p_country_name, '')), 120), ''), cached_row.country_name);
    eff_rg := COALESCE(NULLIF(left(trim(COALESCE(p_region, '')), 120), ''), cached_row.region);
    eff_ct := COALESCE(NULLIF(left(trim(COALESCE(p_city, '')), 120), ''), cached_row.city);
    eff_isp := COALESCE(NULLIF(left(trim(COALESCE(p_isp, '')), 160), ''), cached_row.isp);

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
        eff_cc, eff_cn, eff_rg, eff_ct, eff_isp,
        NULLIF(left(trim(COALESCE(p_referrer_host, '')), 200), ''),
        NULLIF(left(trim(COALESCE(p_user_agent, '')), 300), '')
    ) RETURNING id INTO inserted_id;

    IF p_user_id IS NOT NULL THEN
        UPDATE users
        SET last_seen_ip = clean_ip,
            last_seen_at = NOW()
        WHERE id = p_user_id;

        IF clean_ip NOT IN ('unknown', '127.0.0.1', '::1', '0.0.0.0') THEN
            INSERT INTO user_ip_history (user_id, ip, country_code, country_name, region, city, isp)
            VALUES (p_user_id, clean_ip, eff_cc, eff_cn, eff_rg, eff_ct, eff_isp)
            ON CONFLICT (user_id, ip) DO UPDATE
                SET country_code = COALESCE(EXCLUDED.country_code, user_ip_history.country_code),
                    country_name = COALESCE(EXCLUDED.country_name, user_ip_history.country_name),
                    region = COALESCE(EXCLUDED.region, user_ip_history.region),
                    city = COALESCE(EXCLUDED.city, user_ip_history.city),
                    isp = COALESCE(EXCLUDED.isp, user_ip_history.isp),
                    last_seen_at = NOW(),
                    seen_count = user_ip_history.seen_count + 1;
        END IF;
    END IF;

    IF inserted_id % 250 = 0 THEN
        DELETE FROM geo_traffic_log WHERE created_at < NOW() - INTERVAL '30 days';
    END IF;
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
            'signup_ip', COALESCE(NULLIF(u.signup_ip, ''), fl.ip, gt_u.ip),
            'last_seen_ip', COALESCE(NULLIF(u.last_seen_ip, ''), ll.ip, gt_u.ip),
            'last_seen_at', COALESCE(u.last_seen_at, ll.created_at),
            'country_code', COALESCE(geo_normalize_country_code(u.signup_country_code), geo_normalize_country_code(g.country_code), geo_normalize_country_code(gt_u.country_code), geo_normalize_country_code(u.country)),
            'country_name', COALESCE(NULLIF(u.signup_country, ''), g.country_name, gt_u.country_name, CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'Türkiye' ELSE NULLIF(trim(u.country), '') END),
            'region', COALESCE(NULLIF(u.signup_region, ''), g.region, gt_u.region),
            'city', COALESCE(NULLIF(u.signup_city, ''), g.city, gt_u.city),
            'isp', COALESCE(g.isp, gt_u.isp),
            'preferred_language', COALESCE(NULLIF(u.preferred_language, ''), ns.language),
            'signup_user_agent', u.signup_user_agent,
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
                    'seen_count', h.seen_count
                ) ORDER BY h.last_seen_at DESC)
                FROM (
                    SELECT * FROM user_ip_history WHERE user_id = p_user_id ORDER BY last_seen_at DESC LIMIT 40
                ) h
                LEFT JOIN ip_geo_cache hg ON hg.ip = h.ip
            ), '[]'::jsonb),
            'login_geo', COALESCE((
                SELECT jsonb_object_agg(le.ip, jsonb_build_object(
                    'country_code', geo_normalize_country_code(lg.country_code),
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
        LEFT JOIN LATERAL (
            SELECT gt.ip, gt.country_code, gt.country_name, gt.region, gt.city, gt.isp
            FROM geo_traffic_log gt
            WHERE gt.user_id = u.id AND NULLIF(trim(gt.ip), '') IS NOT NULL
            ORDER BY gt.created_at DESC LIMIT 1
        ) gt_u ON true
        LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fl.ip, ll.ip, gt_u.ip)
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

REVOKE ALL ON FUNCTION geo_record_user_signup(uuid, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION geo_record_user_signup(uuid, text, text, text, text, text, text, text) TO hosting_app;

REVOKE ALL ON FUNCTION geo_record_traffic_hit(text, text, text, smallint, uuid, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION geo_record_traffic_hit(text, text, text, smallint, uuid, text, text, text, text, text, text, text) TO hosting_app;

REVOKE ALL ON FUNCTION admin_user_geo_detail(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_user_geo_detail(uuid, uuid) TO hosting_app;

REVOKE ALL ON FUNCTION geo_lookup_ip_cache(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION geo_lookup_ip_cache(text) TO hosting_app;

REVOKE ALL ON FUNCTION geo_list_unresolved_ips(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION geo_list_unresolved_ips(integer) TO hosting_app;

REVOKE ALL ON FUNCTION admin_users_geo_map(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_users_geo_map(uuid, uuid[]) TO hosting_app;

REVOKE ALL ON FUNCTION admin_audience_report(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_audience_report(uuid, integer) TO hosting_app;

-- 165 — Kayıtsız (potansiyel) ziyaretçi davranışları, sayfa görüntüleme geçmişi, ülke/şehir bazlı pazar talebi
-- ve reklam hedefleme (dönüşüm oranı) analitiği (`visitor_ip_profiles` + `admin_audience_report.visitorDemand`).

-- 2) Kayıtlı + kayıtsız tüm ziyaretçi IP profilleri ve gezilen sayfa davranışları tablosu.
CREATE TABLE IF NOT EXISTS visitor_ip_profiles (
    ip text PRIMARY KEY,
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    country_code text,
    country_name text,
    region text,
    city text,
    isp text,
    preferred_language text,
    first_source text,
    first_medium text,
    first_campaign text,
    first_referrer_host text,
    landing_path text,
    visited_paths text[] NOT NULL DEFAULT ARRAY[]::text[],
    page_views bigint NOT NULL DEFAULT 1,
    api_requests bigint NOT NULL DEFAULT 0,
    first_seen_at timestamptz NOT NULL DEFAULT NOW(),
    last_seen_at timestamptz NOT NULL DEFAULT NOW(),
    last_user_agent text
);

CREATE INDEX IF NOT EXISTS visitor_ip_profiles_last_seen_idx ON visitor_ip_profiles (last_seen_at DESC);
CREATE INDEX IF NOT EXISTS visitor_ip_profiles_country_idx ON visitor_ip_profiles (country_code, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS visitor_ip_profiles_unregistered_idx ON visitor_ip_profiles (last_seen_at DESC) WHERE user_id IS NULL;

ALTER TABLE visitor_ip_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE visitor_ip_profiles FROM PUBLIC;

-- 3) Geçmiş verilerden (geo_traffic_log, user_ip_history ve deployvera-web / deployvera-api Traefik edge loglarından) visitor_ip_profiles tablosunu doldur.
WITH known_user_by_ip AS (
    SELECT DISTINCT ON (h.ip)
        h.ip,
        h.user_id
    FROM user_ip_history h
    JOIN users u ON u.id = h.user_id
    WHERE u.role <> 'admin'
    ORDER BY h.ip, u.email_verified DESC, h.last_seen_at DESC
),
gt_agg AS (
    SELECT
        trim(gt.ip) AS ip,
        MAX(gt.user_id::text)::uuid AS user_id,
        MAX(geo_normalize_country_code(gt.country_code)) AS cc,
        MAX(gt.country_name) AS cn,
        MAX(gt.region) AS rg,
        MAX(gt.city) AS ct,
        MAX(gt.isp) AS isp,
        (ARRAY_REMOVE(ARRAY_AGG(gt.referrer_host ORDER BY gt.created_at ASC), NULL))[1] AS ref_host,
        (ARRAY_REMOVE(ARRAY_AGG(gt.path ORDER BY gt.created_at ASC), NULL))[1] AS first_path,
        (ARRAY_REMOVE(ARRAY_AGG(DISTINCT gt.path), NULL))[1:12] AS paths,
        COUNT(*) FILTER (WHERE gt.path LIKE '/measurement/visit%' OR gt.path NOT LIKE '/%')::bigint AS pviews,
        COUNT(*)::bigint AS areqs,
        MIN(gt.created_at) AS first_ts,
        MAX(gt.created_at) AS last_ts,
        (ARRAY_REMOVE(ARRAY_AGG(gt.user_agent ORDER BY gt.created_at DESC), NULL))[1] AS ua
    FROM geo_traffic_log gt
    WHERE gt.ip IS NOT NULL
      AND trim(gt.ip) NOT IN ('', 'unknown', '127.0.0.1', '::1', '0.0.0.0')
      AND trim(gt.ip) !~ '^(10\.|127\.|192\.168\.|0\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.|fe80:|fc00:|fd00:)'
    GROUP BY trim(gt.ip)
),
edge_web_agg AS (
    SELECT
        trim(dti.ip) AS ip,
        SUM(dti.request_count) FILTER (WHERE dti.coolify_app_uuid = 'fake00000000000000000001')::bigint AS web_hits,
        SUM(dti.request_count) FILTER (WHERE dti.coolify_app_uuid = 'fake00000000000000000002')::bigint AS api_hits,
        MIN(COALESCE(dti.first_seen_at, dti.day::timestamptz)) AS first_ts,
        MAX(COALESCE(dti.last_seen_at, dti.day::timestamptz)) AS last_ts
    FROM deployment_traffic_ips dti
    WHERE dti.coolify_app_uuid IN ('fake00000000000000000001', 'fake00000000000000000002')
      AND dti.ip IS NOT NULL
      AND trim(dti.ip) NOT IN ('', 'unknown', '127.0.0.1', '::1', '0.0.0.0')
      AND trim(dti.ip) !~ '^(10\.|127\.|192\.168\.|0\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.|fe80:|fc00:|fd00:)'
    GROUP BY trim(dti.ip)
),
combined_ips AS (
    SELECT ip FROM gt_agg
    UNION
    SELECT ip FROM edge_web_agg
    UNION
    SELECT ip FROM known_user_by_ip
)
INSERT INTO visitor_ip_profiles (
    ip, user_id, country_code, country_name, region, city, isp,
    first_source, first_medium, first_referrer_host, landing_path,
    visited_paths, page_views, api_requests, first_seen_at, last_seen_at, last_user_agent
)
SELECT
    c.ip,
    COALESCE(ku.user_id, ga.user_id),
    COALESCE(geo_normalize_country_code(g.country_code), ga.cc),
    COALESCE(g.country_name, ga.cn),
    COALESCE(g.region, ga.rg),
    COALESCE(g.city, ga.ct),
    COALESCE(g.isp, ga.isp),
    CASE WHEN ga.ref_host IS NOT NULL THEN 'referral' ELSE 'direct' END,
    CASE WHEN ga.ref_host IS NOT NULL THEN 'referral' ELSE 'none' END,
    ga.ref_host,
    COALESCE(ga.first_path, '/'),
    COALESCE(ga.paths, ARRAY['/']::text[]),
    GREATEST(1, COALESCE(ew.web_hits, 0), COALESCE(ga.pviews, 0)),
    GREATEST(COALESCE(ga.areqs, 0), COALESCE(ew.api_hits, 0)),
    LEAST(COALESCE(ga.first_ts, ew.first_ts, NOW()), COALESCE(ew.first_ts, ga.first_ts, NOW())),
    GREATEST(COALESCE(ga.last_ts, ew.last_ts, NOW()), COALESCE(ew.last_ts, ga.last_ts, NOW())),
    ga.ua
FROM combined_ips c
LEFT JOIN gt_agg ga ON ga.ip = c.ip
LEFT JOIN edge_web_agg ew ON ew.ip = c.ip
LEFT JOIN known_user_by_ip ku ON ku.ip = c.ip
LEFT JOIN ip_geo_cache g ON g.ip = c.ip
WHERE c.ip IS NOT NULL AND c.ip <> ''
ON CONFLICT (ip) DO UPDATE
    SET user_id = COALESCE(visitor_ip_profiles.user_id, EXCLUDED.user_id),
        country_code = COALESCE(EXCLUDED.country_code, visitor_ip_profiles.country_code),
        country_name = COALESCE(EXCLUDED.country_name, visitor_ip_profiles.country_name),
        region = COALESCE(EXCLUDED.region, visitor_ip_profiles.region),
        city = COALESCE(EXCLUDED.city, visitor_ip_profiles.city),
        isp = COALESCE(EXCLUDED.isp, visitor_ip_profiles.isp),
        page_views = GREATEST(visitor_ip_profiles.page_views, EXCLUDED.page_views),
        api_requests = GREATEST(visitor_ip_profiles.api_requests, EXCLUDED.api_requests),
        first_seen_at = LEAST(visitor_ip_profiles.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at = GREATEST(visitor_ip_profiles.last_seen_at, EXCLUDED.last_seen_at),
        last_user_agent = COALESCE(EXCLUDED.last_user_agent, visitor_ip_profiles.last_user_agent);

-- 4) Bir kullanıcı giriş yaptığında veya kayıt olduğunda o IP'nin visitor_ip_profiles kaydını kullanıcıyla eşle.
CREATE OR REPLACE FUNCTION trg_link_visitor_profile_on_user_ip()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE visitor_ip_profiles
    SET user_id = COALESCE(user_id, NEW.user_id),
        country_code = COALESCE(country_code, NEW.country_code),
        country_name = COALESCE(country_name, NEW.country_name),
        region = COALESCE(region, NEW.region),
        city = COALESCE(city, NEW.city),
        isp = COALESCE(isp, NEW.isp),
        last_seen_at = GREATEST(last_seen_at, NEW.last_seen_at)
    WHERE ip = NEW.ip;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_ip_history_link_visitor_trg ON user_ip_history;
CREATE TRIGGER user_ip_history_link_visitor_trg
    AFTER INSERT OR UPDATE ON user_ip_history
    FOR EACH ROW EXECUTE FUNCTION trg_link_visitor_profile_on_user_ip();

-- 5) IP Geo önbelleği güncellendiğinde visitor_ip_profiles tablosunu da güncelle.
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

        UPDATE visitor_ip_profiles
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

-- 6) Canlı sayfa görüntüleme kaydı (kayıtsız veya kayıtlı ziyaretçi deployvera.com sayfalarını gezerken çağrılır).
CREATE OR REPLACE FUNCTION geo_record_visitor_page_view(
    p_ip text,
    p_path text,
    p_user_id uuid DEFAULT NULL,
    p_country_code text DEFAULT NULL,
    p_country_name text DEFAULT NULL,
    p_region text DEFAULT NULL,
    p_city text DEFAULT NULL,
    p_isp text DEFAULT NULL,
    p_language text DEFAULT NULL,
    p_source text DEFAULT NULL,
    p_medium text DEFAULT NULL,
    p_campaign text DEFAULT NULL,
    p_referrer_host text DEFAULT NULL,
    p_user_agent text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_ip text := NULLIF(left(trim(COALESCE(p_ip, '')), 80), '');
    clean_path text := left(COALESCE(NULLIF(trim(p_path), ''), '/'), 200);
    cached_row ip_geo_cache;
    known_uid uuid := p_user_id;
    eff_cc text;
    eff_cn text;
    eff_rg text;
    eff_ct text;
    eff_isp text;
    clean_lang text := NULLIF(lower(left(trim(COALESCE(p_language, '')), 12)), '');
    clean_src text := NULLIF(left(trim(COALESCE(p_source, '')), 80), '');
    clean_med text := NULLIF(left(trim(COALESCE(p_medium, '')), 80), '');
    clean_camp text := NULLIF(left(trim(COALESCE(p_campaign, '')), 120), '');
    clean_ref text := NULLIF(left(trim(COALESCE(p_referrer_host, '')), 200), '');
    clean_ua text := NULLIF(left(trim(COALESCE(p_user_agent, '')), 300), '');
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SERVER_ONLY'; END IF;
    IF clean_ip IS NULL OR clean_ip IN ('unknown', '127.0.0.1', '::1', '0.0.0.0') THEN RETURN; END IF;

    SELECT * INTO cached_row FROM ip_geo_cache WHERE ip = clean_ip LIMIT 1;
    IF known_uid IS NULL THEN
        SELECT h.user_id INTO known_uid
        FROM user_ip_history h
        JOIN users u ON u.id = h.user_id
        WHERE h.ip = clean_ip AND u.role <> 'admin'
        ORDER BY u.email_verified DESC, h.last_seen_at DESC
        LIMIT 1;
    END IF;

    eff_cc := COALESCE(geo_normalize_country_code(p_country_code), geo_normalize_country_code(cached_row.country_code));
    eff_cn := COALESCE(NULLIF(left(trim(COALESCE(p_country_name, '')), 120), ''), cached_row.country_name);
    eff_rg := COALESCE(NULLIF(left(trim(COALESCE(p_region, '')), 120), ''), cached_row.region);
    eff_ct := COALESCE(NULLIF(left(trim(COALESCE(p_city, '')), 120), ''), cached_row.city);
    eff_isp := COALESCE(NULLIF(left(trim(COALESCE(p_isp, '')), 160), ''), cached_row.isp);

    INSERT INTO visitor_ip_profiles (
        ip, user_id, country_code, country_name, region, city, isp,
        preferred_language, first_source, first_medium, first_campaign, first_referrer_host,
        landing_path, visited_paths, page_views, api_requests, first_seen_at, last_seen_at, last_user_agent
    ) VALUES (
        clean_ip,
        known_uid,
        eff_cc, eff_cn, eff_rg, eff_ct, eff_isp,
        clean_lang,
        COALESCE(clean_src, CASE WHEN clean_ref IS NOT NULL THEN 'referral' ELSE 'direct' END),
        COALESCE(clean_med, CASE WHEN clean_ref IS NOT NULL THEN 'referral' ELSE 'none' END),
        clean_camp,
        clean_ref,
        clean_path,
        ARRAY[clean_path],
        1,
        0,
        NOW(),
        NOW(),
        clean_ua
    )
    ON CONFLICT (ip) DO UPDATE
        SET user_id = COALESCE(visitor_ip_profiles.user_id, EXCLUDED.user_id),
            country_code = COALESCE(EXCLUDED.country_code, visitor_ip_profiles.country_code),
            country_name = COALESCE(EXCLUDED.country_name, visitor_ip_profiles.country_name),
            region = COALESCE(EXCLUDED.region, visitor_ip_profiles.region),
            city = COALESCE(EXCLUDED.city, visitor_ip_profiles.city),
            isp = COALESCE(EXCLUDED.isp, visitor_ip_profiles.isp),
            preferred_language = COALESCE(EXCLUDED.preferred_language, visitor_ip_profiles.preferred_language),
            first_source = CASE
                WHEN visitor_ip_profiles.first_source IS NULL OR visitor_ip_profiles.first_source = 'direct'
                THEN COALESCE(EXCLUDED.first_source, visitor_ip_profiles.first_source)
                ELSE visitor_ip_profiles.first_source
            END,
            first_medium = CASE
                WHEN visitor_ip_profiles.first_medium IS NULL OR visitor_ip_profiles.first_medium = 'none'
                THEN COALESCE(EXCLUDED.first_medium, visitor_ip_profiles.first_medium)
                ELSE visitor_ip_profiles.first_medium
            END,
            first_campaign = COALESCE(visitor_ip_profiles.first_campaign, EXCLUDED.first_campaign),
            first_referrer_host = COALESCE(visitor_ip_profiles.first_referrer_host, EXCLUDED.first_referrer_host),
            landing_path = COALESCE(visitor_ip_profiles.landing_path, EXCLUDED.landing_path),
            visited_paths = (
                SELECT COALESCE(ARRAY_AGG(p), ARRAY[clean_path])
                FROM (
                    SELECT p FROM unnest(
                        CASE
                            WHEN clean_path = ANY(visitor_ip_profiles.visited_paths) THEN visitor_ip_profiles.visited_paths
                            ELSE visitor_ip_profiles.visited_paths || ARRAY[clean_path]
                        END
                    ) AS p
                    LIMIT 15
                ) sub
            ),
            page_views = visitor_ip_profiles.page_views + 1,
            last_seen_at = NOW(),
            last_user_agent = COALESCE(EXCLUDED.last_user_agent, visitor_ip_profiles.last_user_agent);
END;
$$;

-- 7) admin_audience_report içine visitorDemand (kayıtsız potansiyel ziyaretçiler, ülke/şehir reklam hedefleme ve dönüşüm oranı) ekle.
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
        ),
        visitors_win AS (
            SELECT
                vp.ip,
                COALESCE(vp.user_id, ku.user_id) AS resolved_user_id,
                COALESCE(geo_normalize_country_code(vp.country_code), geo_normalize_country_code(g.country_code), '??') AS cc,
                COALESCE(vp.country_name, g.country_name, 'Bilinmiyor') AS cn,
                COALESCE(vp.city, g.city, 'Bilinmiyor') AS ct,
                COALESCE(vp.isp, g.isp) AS isp,
                vp.preferred_language,
                COALESCE(vp.first_source, 'direct') AS source,
                COALESCE(vp.first_medium, 'none') AS medium,
                vp.first_campaign AS campaign,
                vp.first_referrer_host AS referrer_host,
                COALESCE(vp.landing_path, '/') AS landing_path,
                vp.visited_paths,
                vp.page_views,
                vp.api_requests,
                vp.first_seen_at,
                vp.last_seen_at,
                vp.last_user_agent
            FROM visitor_ip_profiles vp
            LEFT JOIN ip_geo_cache g ON g.ip = vp.ip
            LEFT JOIN LATERAL (
                SELECT h.user_id
                FROM user_ip_history h
                JOIN users u ON u.id = h.user_id
                WHERE h.ip = vp.ip AND u.role <> 'admin'
                ORDER BY u.email_verified DESC, h.last_seen_at DESC
                LIMIT 1
            ) ku ON true
            WHERE vp.last_seen_at >= since_ts
        ),
        demand_by_country AS (
            SELECT
                vw.cc AS country_code,
                MAX(vw.cn) AS country_name,
                COUNT(DISTINCT vw.ip)::integer AS total_visitor_ips,
                COUNT(DISTINCT vw.ip) FILTER (WHERE vw.resolved_user_id IS NULL)::integer AS unregistered_ips,
                COUNT(DISTINCT vw.ip) FILTER (WHERE vw.resolved_user_id IS NOT NULL)::integer AS registered_ips,
                COALESCE((SELECT count(*)::integer FROM user_enriched ue WHERE ue.country_code = vw.cc), 0) AS registered_users,
                COALESCE(SUM(vw.page_views + vw.api_requests) FILTER (WHERE vw.resolved_user_id IS NULL), 0)::bigint AS unregistered_requests,
                CASE
                    WHEN COUNT(DISTINCT vw.ip) > 0
                    THEN ROUND((COUNT(DISTINCT vw.ip) FILTER (WHERE vw.resolved_user_id IS NOT NULL)::numeric * 100.0) / COUNT(DISTINCT vw.ip)::numeric, 1)
                    ELSE 0
                END AS conversion_pct
            FROM visitors_win vw
            GROUP BY vw.cc
            ORDER BY unregistered_ips DESC, total_visitor_ips DESC
            LIMIT 35
        ),
        demand_top_pages AS (
            SELECT
                p AS path,
                COUNT(DISTINCT vw.ip)::integer AS visitor_ips,
                COUNT(DISTINCT vw.ip) FILTER (WHERE vw.resolved_user_id IS NULL)::integer AS unregistered_ips,
                SUM(vw.page_views)::bigint AS total_views
            FROM visitors_win vw,
            LATERAL unnest(CASE WHEN array_length(vw.visited_paths, 1) > 0 THEN vw.visited_paths ELSE ARRAY[vw.landing_path] END) AS p
            WHERE p IS NOT NULL AND p NOT LIKE '/api/%' AND p NOT LIKE '/measurement/%'
            GROUP BY p
            ORDER BY unregistered_ips DESC, visitor_ips DESC
            LIMIT 15
        ),
        unregistered_list AS (
            SELECT
                vw.ip,
                vw.cc AS country_code,
                vw.cn AS country_name,
                vw.ct AS city,
                vw.isp,
                vw.preferred_language,
                vw.source,
                vw.medium,
                vw.campaign,
                vw.referrer_host,
                vw.landing_path,
                vw.visited_paths,
                vw.page_views,
                vw.api_requests,
                vw.first_seen_at,
                vw.last_seen_at,
                vw.last_user_agent
            FROM visitors_win vw
            WHERE vw.resolved_user_id IS NULL
            ORDER BY vw.last_seen_at DESC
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
            'projectTraffic', COALESCE((SELECT (admin_deployment_traffic_report(p_admin_id, win_days, NULL))->'projects'), '[]'::jsonb),
            'visitorDemand', jsonb_build_object(
                'summary', jsonb_build_object(
                    'totalVisitorIps', (SELECT count(DISTINCT ip)::integer FROM visitors_win),
                    'unregisteredVisitorIps', (SELECT count(DISTINCT ip) FILTER (WHERE resolved_user_id IS NULL)::integer FROM visitors_win),
                    'registeredVisitorIps', (SELECT count(DISTINCT ip) FILTER (WHERE resolved_user_id IS NOT NULL)::integer FROM visitors_win),
                    'unregisteredRequests', (SELECT COALESCE(SUM(page_views + api_requests) FILTER (WHERE resolved_user_id IS NULL), 0)::bigint FROM visitors_win),
                    'conversionRatePct', (
                        SELECT CASE
                            WHEN count(DISTINCT ip) > 0
                            THEN ROUND((count(DISTINCT ip) FILTER (WHERE resolved_user_id IS NOT NULL)::numeric * 100.0) / count(DISTINCT ip)::numeric, 1)
                            ELSE 0
                        END
                        FROM visitors_win
                    )
                ),
                'byCountryDemand', COALESCE((SELECT jsonb_agg(demand_by_country) FROM demand_by_country), '[]'::jsonb),
                'topPages', COALESCE((SELECT jsonb_agg(demand_top_pages) FROM demand_top_pages), '[]'::jsonb),
                'unregisteredVisitors', COALESCE((SELECT jsonb_agg(unregistered_list) FROM unregistered_list), '[]'::jsonb)
            )
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION geo_record_visitor_page_view(text, text, uuid, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION geo_record_visitor_page_view(text, text, uuid, text, text, text, text, text, text, text, text, text, text, text) TO hosting_app;

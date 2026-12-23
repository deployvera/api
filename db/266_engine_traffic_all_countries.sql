-- 266 — engine_traffic_summary artık bütün ülkeleri döndürür (257 uygulama başına 5, toplamda 10 ülke veriyordu).
-- Erişim haritası bu yüzden kalan ülkeleri boş gösteriyordu. İmza, pencere ve yetkiler 257 ile aynı.
-- Geri almak: 257'deki CREATE OR REPLACE FUNCTION'ı yeniden çalıştır.
CREATE OR REPLACE FUNCTION engine_traffic_summary(p_uuids text[], p_days integer)
RETURNS TABLE (scope text, app_uuid text, requests bigint, s2xx bigint, s3xx bigint, s4xx bigint, s5xx bigint,
               duration_ms bigint, unique_ips bigint, last_at timestamptz, countries jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    since date;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    IF p_days IS NULL OR p_days NOT IN (1, 7, 30) THEN
        RAISE EXCEPTION 'INVALID_DAYS';
    END IF;
    since := CURRENT_DATE - (p_days - 1);
    RETURN QUERY
    WITH daily AS (
        SELECT t.coolify_app_uuid AS a, sum(t.total_requests) AS req, sum(t.status_2xx) AS c2, sum(t.status_3xx) AS c3,
               sum(t.status_4xx) AS c4, sum(t.status_5xx) AS c5, sum(t.total_duration_ms) AS dur, max(t.last_request_at) AS last_ts
        FROM deployment_traffic_daily t
        WHERE t.coolify_app_uuid = ANY (p_uuids) AND t.day >= since
        GROUP BY t.coolify_app_uuid
    ),
    ips AS (
        SELECT i.coolify_app_uuid AS a, i.ip, sum(i.request_count) AS n
        FROM deployment_traffic_ips i
        WHERE i.coolify_app_uuid = ANY (p_uuids) AND i.day >= since
        GROUP BY i.coolify_app_uuid, i.ip
    ),
    ip_total AS (
        SELECT x.a, count(*) AS uniq FROM ips x GROUP BY x.a
    ),
    by_country AS (
        SELECT x.a, COALESCE(NULLIF(g.country_code, ''), '??') AS cc, sum(x.n) AS n
        FROM ips x LEFT JOIN ip_geo_cache g ON g.ip = x.ip
        GROUP BY x.a, COALESCE(NULLIF(g.country_code, ''), '??')
    ),
    app_ranked AS (
        SELECT c.a, c.cc, c.n, row_number() OVER (PARTITION BY c.a ORDER BY c.n DESC, c.cc) AS rk FROM by_country c
    ),
    app_top AS (
        SELECT r.a, jsonb_agg(jsonb_build_object('code', r.cc, 'requests', r.n) ORDER BY r.rk) AS js
        FROM app_ranked r GROUP BY r.a
    ),
    all_country AS (
        SELECT c.cc, sum(c.n) AS n FROM by_country c GROUP BY c.cc
    ),
    all_top AS (
        SELECT jsonb_agg(jsonb_build_object('code', z.cc, 'requests', z.n) ORDER BY z.n DESC, z.cc) AS js
        FROM (SELECT * FROM all_country) z
    )
    SELECT 'app'::text, d.a, d.req::bigint, d.c2::bigint, d.c3::bigint, d.c4::bigint, d.c5::bigint, d.dur::bigint,
           COALESCE(u.uniq, 0)::bigint, d.last_ts, COALESCE(tp.js, '[]'::jsonb)
    FROM daily d
    LEFT JOIN ip_total u ON u.a = d.a
    LEFT JOIN app_top tp ON tp.a = d.a
    UNION ALL
    SELECT 'total'::text, NULL::text, COALESCE((SELECT sum(d.req) FROM daily d), 0)::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint,
           (SELECT count(DISTINCT x.ip) FROM ips x)::bigint, NULL::timestamptz, COALESCE((SELECT js FROM all_top), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION engine_traffic_summary(text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine_traffic_summary(text[], integer) TO hosting_app;

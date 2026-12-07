
CREATE OR REPLACE FUNCTION analytics_visitor_classes(p_since timestamptz)
RETURNS TABLE (ip text, linked boolean, country_code text, page_views bigint, api_requests bigint, requests bigint, signals text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    WITH vp AS (
        SELECT p.ip,
               (p.user_id IS NOT NULL OR EXISTS (
                    SELECT 1 FROM user_ip_history h JOIN users u ON u.id = h.user_id
                    WHERE h.ip = p.ip AND u.role <> 'admin')) AS linked,
               COALESCE(geo_normalize_country_code(p.country_code), geo_normalize_country_code(g.country_code), '??') AS cc,
               concat_ws(' ', COALESCE(p.isp, g.isp), g.org) AS isp_org,
               p.page_views, p.api_requests,
               COALESCE(p.visited_paths, ARRAY[]::text[]) || CASE WHEN p.landing_path IS NULL THEN ARRAY[]::text[] ELSE ARRAY[p.landing_path] END AS profile_paths,
               p.last_user_agent
        FROM visitor_ip_profiles p
        LEFT JOIN ip_geo_cache g ON g.ip = p.ip
        WHERE p.last_seen_at >= p_since
    ),
    hits AS MATERIALIZED (
        SELECT l.ip, l.path, l.user_agent, date_trunc('day', l.created_at) AS d, count(*) AS n
        FROM geo_traffic_log l
        WHERE l.created_at >= p_since AND l.ip IN (SELECT v.ip FROM vp v)
        GROUP BY l.ip, l.path, l.user_agent, date_trunc('day', l.created_at)
    ),
    ua_cls AS (SELECT u.ua, analytics_is_bot_ua(u.ua) AS is_bot FROM (SELECT DISTINCT user_agent AS ua FROM hits) u),
    path_cls AS (SELECT q.path, analytics_is_crawl_path(q.path) AS is_crawl FROM (SELECT DISTINCT path FROM hits) q),
    hits_cls AS (
        SELECT h.*, COALESCE(uc.is_bot, false) AS is_bot, COALESCE(pc.is_crawl, false) AS is_crawl
        FROM hits h
        LEFT JOIN ua_cls uc ON uc.ua IS NOT DISTINCT FROM h.user_agent
        LEFT JOIN path_cls pc ON pc.path = h.path
    ),
    gt AS (
        SELECT h.ip,
               sum(h.n) AS reqs,
               sum(h.n) FILTER (WHERE NOT h.is_crawl) AS noncrawl_reqs,
               bool_or(h.is_bot) AS bot_ua,
               (array_agg(DISTINCT h.path))[1:50] AS paths
        FROM hits_cls h
        GROUP BY h.ip
    ),
    rate AS (
        SELECT x.ip, max(x.n) AS max_day
        FROM (SELECT h.ip, h.d, sum(h.n) AS n FROM hits h GROUP BY h.ip, h.d) x
        GROUP BY x.ip
    ),
    j AS (
        SELECT vp.*, COALESCE(gt.reqs, 0) AS reqs, COALESCE(gt.noncrawl_reqs, 0) AS noncrawl_reqs,
               COALESCE(gt.bot_ua, false) AS gt_bot_ua, COALESCE(rate.max_day, 0) AS max_day,
               (SELECT count(DISTINCT x) FROM unnest(vp.profile_paths || COALESCE(gt.paths, ARRAY[]::text[])) x) AS dpaths,
               EXISTS (SELECT 1 FROM unnest(vp.profile_paths) x WHERE NOT analytics_is_crawl_path(x)) AS profile_noncrawl
        FROM vp LEFT JOIN gt ON gt.ip = vp.ip LEFT JOIN rate ON rate.ip = vp.ip
    )
    SELECT j.ip, j.linked, j.cc, j.page_views, j.api_requests, j.reqs::bigint,
           CASE WHEN j.linked THEN ARRAY[]::text[] ELSE array_remove(ARRAY[
               CASE WHEN analytics_is_bot_ua(j.last_user_agent) OR j.gt_bot_ua THEN 'BOT_UA' END,
               CASE WHEN (j.reqs > 0 OR cardinality(j.profile_paths) > 0) AND j.noncrawl_reqs = 0 AND NOT j.profile_noncrawl THEN 'CRAWL_PATHS_ONLY' END,
               CASE WHEN j.page_views = 0 AND j.api_requests + j.reqs > 0 THEN 'API_ONLY' END,
               CASE WHEN j.max_day > 1000 THEN 'HIGH_RATE' END,
               CASE WHEN j.cc = '??' AND j.dpaths <= 1 THEN 'UNKNOWN_SINGLE_PATH' END,
               CASE WHEN analytics_is_datacenter(j.isp_org) AND j.page_views <= 1 AND j.dpaths <= 2 THEN 'DATACENTER_NO_ENGAGEMENT' END
           ], NULL) END
    FROM j;
$$;

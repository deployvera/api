-- 192 — Askıya alınmış hesaplar yönetici istatistiklerinden çıkarıldı.
-- admin_counts (özet kartları): kullanıcı sayısı ve son 30 gün yeni kullanıcı askıdakileri saymaz; hizmet ve
-- dağıtım toplamları askıdaki hesaplara ait kayıtları saymaz. suspended_users kartı ayrı sayım olarak kalır;
-- ciro/fatura rakamları değişmez.
-- admin_audience_report ve admin_city_drilldown (kitle haritası, şehir ayrıntısı): kullanıcı tabanı
-- status NOT IN ('DELETED','SUSPENDED').
-- Tanımlar canlıdaki son sürümden (pg_get_functiondef) alındı; yalnız bu filtreler değişti.
-- Geri almak: aynı fonksiyonlarda 'SUSPENDED' filtrelerini kaldırın (önceki tanımlar db/162, 165, 180).

CREATE OR REPLACE FUNCTION public.admin_audience_report(p_admin_id uuid, p_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
            WHERE u.role = 'user' AND u.email_verified IS TRUE AND u.status NOT IN ('DELETED', 'SUSPENDED')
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
$function$;

CREATE OR REPLACE FUNCTION public.admin_city_drilldown(p_admin_id uuid, p_country text, p_city text, p_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    win_days integer := greatest(1, least(COALESCE(p_days, 30), 365));
    since_ts timestamptz := NOW() - make_interval(days => win_days);
    cc text := geo_normalize_country_code(p_country);
    cty text := NULLIF(trim(COALESCE(p_city, '')), '');
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;
    IF cc IS NULL OR cty IS NULL THEN
        RAISE EXCEPTION 'country and city required' USING ERRCODE = '22023';
    END IF;

    RETURN (
        WITH city_users AS (
            SELECT
                u.id, u.email, u.name, u.surname, u.created_at,
                COALESCE(
                    geo_normalize_country_code(u.signup_country_code),
                    geo_normalize_country_code(g.country_code),
                    geo_normalize_country_code(fh.country_code),
                    geo_normalize_country_code(lh.country_code),
                    geo_normalize_country_code(gt_u.country_code),
                    geo_normalize_country_code(u.country),
                    '??'
                ) AS country_code,
                COALESCE(NULLIF(u.signup_city, ''), g.city, fh.city, lh.city, gt_u.city, NULLIF(trim(u.city), ''), 'Bilinmiyor') AS city
            FROM users u
            LEFT JOIN LATERAL (
                SELECT h.ip, h.country_code, h.city FROM user_ip_history h
                WHERE h.user_id = u.id AND NULLIF(trim(h.ip), '') IS NOT NULL
                ORDER BY h.first_seen_at ASC LIMIT 1
            ) fh ON true
            LEFT JOIN LATERAL (
                SELECT h.ip, h.country_code, h.city FROM user_ip_history h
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
                SELECT gt.ip, gt.country_code, gt.city FROM geo_traffic_log gt
                WHERE gt.user_id = u.id AND NULLIF(trim(gt.ip), '') IS NOT NULL
                ORDER BY gt.created_at DESC LIMIT 1
            ) gt_u ON true
            LEFT JOIN ip_geo_cache g ON g.ip = COALESCE(NULLIF(u.signup_ip, ''), fh.ip, lh.ip, fl.ip, ll.ip, gt_u.ip)
            WHERE u.role = 'user' AND u.email_verified IS TRUE AND u.status NOT IN ('DELETED', 'SUSPENDED')
        ),
        members AS (
            SELECT cu.*,
                (SELECT count(*)::integer FROM services s
                  WHERE s.user_id = cu.id AND s.status = 'ACTIVE' AND NOT COALESCE(s.is_sandbox, false)) AS active_services,
                (SELECT count(*)::integer FROM deployments d WHERE d.user_id = cu.id AND d.status = 'LIVE') AS live_projects,
                (SELECT s.plan_id FROM services s
                  WHERE s.user_id = cu.id AND s.status IN ('ACTIVE', 'PROVISIONING') AND NOT COALESCE(s.is_sandbox, false)
                  ORDER BY s.unit_price DESC, s.created_at LIMIT 1) AS plan_id,
                EXISTS (SELECT 1 FROM services s
                  WHERE s.user_id = cu.id AND s.status IN ('ACTIVE', 'PROVISIONING')
                    AND s.unit_price > 0 AND s.is_trial IS NOT TRUE) AS is_paid
            FROM city_users cu
            WHERE cu.country_code = cc AND cu.city = cty
        ),
        req AS (
            SELECT count(*)::integer AS requests
            FROM geo_traffic_log gt
            LEFT JOIN ip_geo_cache g ON g.ip = gt.ip
            WHERE gt.created_at >= since_ts
              AND COALESCE(geo_normalize_country_code(gt.country_code), geo_normalize_country_code(g.country_code), '??') = cc
              AND COALESCE(gt.city, g.city, 'Bilinmiyor') = cty
        ),
        days AS (
            SELECT d::date AS day
            FROM generate_series((since_ts)::date, NOW()::date, interval '1 day') d
        ),
        series AS (
            SELECT dd.day, count(m.id)::integer AS registrations
            FROM days dd
            LEFT JOIN members m ON m.created_at::date = dd.day
            GROUP BY dd.day
            ORDER BY dd.day
        ),
        people AS (
            SELECT
                m.id AS user_id,
                trim(COALESCE(NULLIF(m.name, ''), '') || ' ' || COALESCE(left(NULLIF(m.surname, ''), 1) || '.', '')) AS display_name,
                m.created_at AS registered_at,
                m.plan_id,
                m.is_paid,
                m.live_projects,
                CASE
                    WHEN position('@' IN m.email) > 1
                    THEN left(m.email, 1) || '***@' || split_part(m.email, '@', 2)
                    ELSE '***'
                END AS masked_email
            FROM members m
            ORDER BY m.created_at DESC
            LIMIT 20
        )
        SELECT jsonb_build_object(
            'days', win_days,
            'countryCode', cc,
            'city', cty,
            'registrations', (SELECT count(*)::integer FROM members),
            'recentRegistrations', (SELECT count(*)::integer FROM members WHERE created_at >= since_ts),
            'activeServices', (SELECT COALESCE(sum(active_services), 0)::integer FROM members),
            'requests', (SELECT requests FROM req),
            'firstRegisteredAt', (SELECT min(created_at) FROM members),
            'lastRegisteredAt', (SELECT max(created_at) FROM members),
            'plans', jsonb_build_object(
                'free', (SELECT count(*)::integer FROM members WHERE NOT is_paid),
                'paid', (SELECT count(*)::integer FROM members WHERE is_paid)
            ),
            'dailyRegistrations', COALESCE((SELECT jsonb_agg(jsonb_build_object('day', series.day, 'count', series.registrations) ORDER BY series.day) FROM series), '[]'::jsonb),
            'people', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'userId', p.user_id, 'displayName', p.display_name, 'registeredAt', p.registered_at,
                'planId', p.plan_id, 'isPaid', p.is_paid, 'liveProjects', p.live_projects, 'maskedEmail', p.masked_email
            ) ORDER BY p.registered_at DESC) FROM people p), '[]'::jsonb)
        )
    );
END
$function$;

CREATE OR REPLACE FUNCTION public.admin_counts()
 RETURNS TABLE(users bigint, active_users bigint, pending_users bigint, suspended_users bigint, new_users_30d bigint, services bigint, active_services bigint, pending_services bigint, deployments bigint, live_deployments bigint, building_deployments bigint, failed_deployments bigint, invoices bigint, unpaid_invoices bigint, overdue_invoices bigint, revenue_month numeric, revenue_total numeric, outstanding numeric, revenue_month_usd numeric, revenue_total_usd numeric, outstanding_usd numeric, stale_pending_users bigint, pilot_claimed bigint, pilot_remaining bigint, sandbox_paid_invoices bigint, sandbox_revenue_try numeric, sandbox_revenue_usd numeric, sandbox_revenue_eur numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
SELECT
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status NOT IN ('DELETED', 'SUSPENDED')),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status='ACTIVE'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE AND status='PENDING_VERIFICATION'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status='SUSPENDED'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status NOT IN ('DELETED', 'SUSPENDED') AND created_at >= NOW()-INTERVAL '30 days'),
  (SELECT count(*) FROM services WHERE status <> 'TERMINATED' AND NOT is_sandbox AND user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM services WHERE status='ACTIVE' AND NOT is_sandbox AND user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM services WHERE status IN ('PENDING','PROVISIONING') AND NOT is_sandbox AND user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM deployments WHERE user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM deployments WHERE status='LIVE' AND user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM deployments WHERE status IN ('QUEUED','BUILDING','STARTING') AND user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM deployments WHERE status='FAILED' AND user_id NOT IN (SELECT id FROM users WHERE status = 'SUSPENDED')),
  (SELECT count(*) FROM invoices WHERE NOT is_sandbox AND NOT is_free_discount),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND due_at<NOW() AND NOT is_sandbox),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='TRY' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='USD' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND NOT is_sandbox AND NOT is_free_discount AND total>0 AND currency='USD'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND NOT is_sandbox AND currency='USD'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE
     AND status='PENDING_VERIFICATION' AND created_at < NOW()-interval '72 hours'),
  (SELECT count(*) FROM design_partner_pilots),
  (SELECT GREATEST(0, 3-count(*)) FROM design_partner_pilots),
  (SELECT count(*) FROM invoices WHERE status='PAID' AND is_sandbox),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND is_sandbox AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND is_sandbox AND currency='USD'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND is_sandbox AND currency='EUR');
$function$;

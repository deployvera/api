-- 180 — Kitle haritası şehir kırılımı: bir ülke+şehir için kayıt/hizmet/istek özeti, günlük kayıt serisi ve
-- en fazla 20 kişilik liste (maskeli e-posta). Şehir ve ülke çözümü admin_audience_report (165) ile aynı COALESCE zincirini kullanır.
-- Uygulama rolü tabloları doğrudan okuyamaz; yalnız yönetici doğrulayan SECURITY DEFINER fonksiyonu çağırır.
-- Ham e-posta bu fonksiyondan çıkmaz (yerel kısmın ilk harfi + *** + alan adı).
-- Geri almak: DROP FUNCTION admin_city_drilldown(uuid, text, text, integer).

CREATE OR REPLACE FUNCTION admin_city_drilldown(
    p_admin_id uuid, p_country text, p_city text, p_days integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
            WHERE u.role = 'user' AND u.email_verified IS TRUE AND u.status <> 'DELETED'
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
$$;
REVOKE ALL ON FUNCTION admin_city_drilldown(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_city_drilldown(uuid, text, text, integer) TO hosting_app;

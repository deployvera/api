-- 178 — "En aktif müşteriler" listesi (yönetici, salt okunur; ücretli plana geçiş için birebir iletişim).
-- Skor (0-100, belgelenmiş ağırlıklar): canlı dağıtım 30 (3 ve üstü tam puan), pencerede build/deploy 25 (10 ve üstü tam),
-- son görülme 20 (doğrusal azalır; pencere dışı 0), özel alan adı 10, limit baskısı 15 (kota dolu 15, >=%80 10).
-- Hariç: yönetici/yönetici olmayan test-iç hesaplar (e-posta alan adı/desen), durumu ACTIVE olmayanlar, e-postası doğrulanmamışlar,
-- askıda hizmeti olanlar, açık ya da kötü niyet şüpheli kötüye kullanım sinyali olanlar. Ücretliler varsayılan hariç (bayrakla dahil).
-- Çekirdek fonksiyon yalnız tablo sahibine açıktır (MCP kullanır); uygulama rolü yalnız yönetici doğrulayan sarmalayıcıyı çağırır.
-- Geri almak: DROP FUNCTION admin_active_customers(uuid,integer,integer,boolean,text[]), active_customers_core(integer,integer,boolean,text[]).

CREATE OR REPLACE FUNCTION active_customers_core(
    p_days integer DEFAULT 14, p_limit integer DEFAULT 25, p_include_paid boolean DEFAULT false,
    p_exclude_domains text[] DEFAULT ARRAY['deployvera.com','example.com','example.org','example.net','test.com']
)
RETURNS TABLE (
    user_id uuid, name text, email text, country_code text, plan_id text, signed_up_at timestamptz,
    last_seen_at timestamptz, live_deployments integer, failed_deployments integer, recent_builds integer,
    memory_mb_limit integer, app_quota integer, apps_used integer, has_custom_domain boolean,
    limit_pressure text, open_tickets integer, is_paid boolean, project_names text[], score integer
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    WITH win AS (SELECT LEAST(GREATEST(COALESCE(p_days, 14), 1), 90) AS d,
                        LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100) AS lim),
    base AS (
        SELECT u.id, u.name::text AS name, u.email::text AS email,
               NULLIF(upper(u.signup_country_code), '') AS cc, u.created_at,
               COALESCE(u.last_active_at, u.last_seen_at) AS seen,
               (SELECT COUNT(*) FROM deployments d WHERE d.user_id = u.id AND d.status = 'LIVE')::int AS live,
               (SELECT COUNT(*) FROM deployments d WHERE d.user_id = u.id AND d.status = 'FAILED')::int AS failed,
               (SELECT COUNT(*) FROM deployments d WHERE d.user_id = u.id AND d.status <> 'STOPPED')::int AS apps,
               (SELECT COUNT(*) FROM deployment_events e WHERE e.user_id = u.id AND e.action = 'DEPLOY'
                   AND e.created_at >= now() - make_interval(days => (SELECT d FROM win)))::int AS builds,
               EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = u.id AND d.custom_domain IS NOT NULL) AS custom,
               (SELECT COUNT(*) FROM tickets t WHERE t.user_id = u.id AND t.status <> 'CLOSED')::int AS tix,
               (SELECT s.plan_id FROM services s WHERE s.user_id = u.id AND s.status IN ('ACTIVE','PROVISIONING')
                    ORDER BY s.unit_price DESC, s.created_at LIMIT 1) AS plan,
               (SELECT COALESCE(MAX(s.memory_mb), 0) FROM services s WHERE s.user_id = u.id AND s.status IN ('ACTIVE','PROVISIONING'))::int AS mem,
               (SELECT COALESCE(SUM(s.app_quota), 0) FROM services s WHERE s.user_id = u.id AND s.status IN ('ACTIVE','PROVISIONING'))::int AS quota,
               EXISTS (SELECT 1 FROM services s WHERE s.user_id = u.id AND s.status IN ('ACTIVE','PROVISIONING')
                       AND s.unit_price > 0 AND s.is_trial IS NOT TRUE) AS paid,
               ARRAY(SELECT d.name FROM deployments d WHERE d.user_id = u.id AND d.status = 'LIVE' ORDER BY d.name LIMIT 5) AS projects
        FROM users u
        WHERE u.role = 'user' AND u.status = 'ACTIVE' AND u.email_verified IS TRUE
          AND NOT (lower(split_part(u.email, '@', 2)) = ANY (SELECT lower(x) FROM unnest(COALESCE(p_exclude_domains, ARRAY[]::text[])) x))
          AND lower(u.email) !~ '(^|[^a-z])(test|demo|dummy|noreply)([^a-z]|$)'
          AND NOT EXISTS (SELECT 1 FROM services s WHERE s.user_id = u.id AND s.status = 'SUSPENDED')
          AND NOT EXISTS (SELECT 1 FROM abuse_signal_events a WHERE a.user_id = u.id
                          AND (a.status = 'OPEN' OR (a.classification = 'MALICIOUS_SUSPECTED' AND a.status <> 'DISMISSED')))
    ),
    scored AS (
        SELECT b.*,
               CASE WHEN b.quota > 0 AND b.apps >= b.quota THEN 'LIMIT'
                    WHEN b.quota > 0 AND b.apps::numeric / b.quota >= 0.8 THEN 'NEAR' ELSE 'NONE' END AS pressure,
               ROUND(
                 30 * LEAST(b.live, 3) / 3.0
               + 25 * LEAST(b.builds, 10) / 10.0
               + 20 * GREATEST(0, 1 - EXTRACT(EPOCH FROM (now() - COALESCE(b.seen, '-infinity'::timestamptz)))
                                     / (86400.0 * (SELECT d FROM win)))
               + 10 * (CASE WHEN b.custom THEN 1 ELSE 0 END)
               + 15 * (CASE WHEN b.quota > 0 AND b.apps >= b.quota THEN 1
                            WHEN b.quota > 0 AND b.apps::numeric / b.quota >= 0.8 THEN 0.67 ELSE 0 END)
               )::int AS sc
        FROM base b
    )
    SELECT s.id, s.name, s.email, s.cc, s.plan, s.created_at, s.seen, s.live, s.failed, s.builds, s.mem, s.quota, s.apps,
           s.custom, s.pressure, s.tix, s.paid, s.projects, LEAST(100, GREATEST(0, s.sc))
    FROM scored s
    WHERE (p_include_paid IS TRUE OR s.paid IS FALSE)
      AND (s.live > 0 OR s.builds > 0 OR s.seen >= now() - make_interval(days => (SELECT d FROM win)))
    ORDER BY LEAST(100, GREATEST(0, s.sc)) DESC, s.seen DESC NULLS LAST
    LIMIT (SELECT lim FROM win);
$$;
REVOKE ALL ON FUNCTION active_customers_core(integer, integer, boolean, text[]) FROM PUBLIC, hosting_app;

CREATE OR REPLACE FUNCTION admin_active_customers(
    p_admin_id uuid, p_days integer DEFAULT 14, p_limit integer DEFAULT 25, p_include_paid boolean DEFAULT false,
    p_exclude_domains text[] DEFAULT ARRAY['deployvera.com','example.com','example.org','example.net','test.com']
)
RETURNS TABLE (
    user_id uuid, name text, email text, country_code text, plan_id text, signed_up_at timestamptz,
    last_seen_at timestamptz, live_deployments integer, failed_deployments integer, recent_builds integer,
    memory_mb_limit integer, app_quota integer, apps_used integer, has_custom_domain boolean,
    limit_pressure text, open_tickets integer, is_paid boolean, project_names text[], score integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT * FROM active_customers_core(p_days, p_limit, p_include_paid, p_exclude_domains);
END $$;
REVOKE ALL ON FUNCTION admin_active_customers(uuid, integer, integer, boolean, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_active_customers(uuid, integer, integer, boolean, text[]) TO hosting_app;

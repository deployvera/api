-- 181 — Dürüst analitik: bot filtreli gerçek ziyaretçi tahmini, kayıt kalitesi, büyüme hunisi, kaynak kırılımı
-- ve ölçüm (davranış) durumu. Tanımlar: docs/ANALYTICS_DEFINITIONS.md. Hepsi türetilmiş okuma fonksiyonudur; yeni tablo yoktur.
-- Uygulama rolü (hosting_app) ham tablolara doğrudan erişmez: dışarıya yalnız yönetici doğrulayan SECURITY DEFINER sarmalayıcılar açılır,
-- çekirdek/yardımcı fonksiyonlar tablo sahibine kalır. Idempotent (CREATE OR REPLACE).
-- Geri almak: DROP FUNCTION admin_growth_report(uuid,integer,text[]), admin_measurement_status(uuid,text),
--   analytics_visitor_classes(timestamptz), analytics_channel(text,text,text), analytics_is_bot_ua(text),
--   analytics_is_crawl_path(text), analytics_is_datacenter(text), analytics_email_domain(text).

-- 1) Saf yardımcılar (IMMUTABLE; tabloya dokunmaz, herkese açılabilir ama gerek yok → yalnız sahip).
CREATE OR REPLACE FUNCTION analytics_is_bot_ua(p_ua text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    SELECT COALESCE(lower(p_ua) ~ (
        '(googlebot|google-inspectiontool|bingbot|bingpreview|adidxbot|msnbot|slurp|duckduckbot|baiduspider|yandexbot|yandex\.com/bots|sogou|applebot|'
        'facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|whatsapp|skypeuripreview|'
        'ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|serpstatbot|blexbot|seokicks|bytespider|bytedance|'
        'gptbot|chatgpt-user|oai-searchbot|claudebot|claude-web|claude-user|anthropic-ai|perplexitybot|perplexity-user|ccbot|amazonbot|'
        'meta-externalagent|cohere-ai|diffbot|dataforseo|imagesiftbot|omgili|youbot|ia_archiver|archive\.org_bot|'
        'screaming frog|uptimerobot|pingdom|statuscake|site24x7|zgrab|masscan|nmap|nikto|sqlmap|censys|shodan|netcraft|expanse|internet-measurement|'
        'headlesschrome|phantomjs|puppeteer|playwright|selenium|python-requests|python-urllib|aiohttp|httpx|go-http-client|'
        'curl/|wget/|libwww-perl|java/[0-9]|apache-httpclient|node-fetch|axios/|undici|scrapy|postmanruntime|'
        '(^|[^a-z])(bot|crawler|spider|scraper)([^a-z]|$))'
    ), false);
$$;

CREATE OR REPLACE FUNCTION analytics_is_crawl_path(p_path text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    SELECT COALESCE(lower(split_part(p_path, '?', 1)) ~ (
        '^(/[a-z]{2})?/(robots\.txt|sitemap[^/]*\.xml(\.gz)?|llms(-full)?\.txt|ads\.txt|security\.txt|humans\.txt|favicon\.ico|\.well-known(/|$)|'
        '\.env|\.git(/|$)|\.svn|\.ds_store|\.aws|\.htaccess|wp-[a-z]+|wordpress|xmlrpc\.php|phpmyadmin|pma(/|$)|admin\.php|administrator|phpinfo|'
        'server-status|cgi-bin|vendor/|actuator|config\.(json|php|yml)|backup|shell\.php|eval-stdin)'
    ), false);
$$;

-- Veri merkezi/barındırma sağlayıcısı: yalnız ip_geo_cache'in isp/org metnine bakar (ASN tablosu yoktur; uydurma yok).
CREATE OR REPLACE FUNCTION analytics_is_datacenter(p_isp_org text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    SELECT COALESCE(lower(p_isp_org) ~ (
        '(amazon|aws|\yec2\y|google (cloud|llc)|googleusercontent|microsoft (azure|corporation)|azure|digitalocean|hetzner|ovh|linode|akamai|vultr|choopa|'
        'oracle (cloud|corporation)|alibaba|aliyun|tencent|contabo|leaseweb|m247|cloudflare|scaleway|ionos|hostinger|godaddy|quadranet|colocrossing|psychz|'
        'datacamp|packet host|equinix|rackspace|upcloud|kamatera|netcup|hosting|\yvps\y|data ?cent(er|re)|dedicated server|cloud (computing|services|hosting))'
    ), false);
$$;

CREATE OR REPLACE FUNCTION analytics_email_domain(p_email text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    SELECT NULLIF(lower(btrim(split_part(COALESCE(p_email, ''), '@', 2))), '');
$$;

-- Kayıt kaynağı kovası: X, LinkedIn, Google, MCP/Claude dizini, diğer yönlendiren, doğrudan, bilinmeyen.
CREATE OR REPLACE FUNCTION analytics_channel(p_source text, p_medium text, p_referrer_host text, p_has_row boolean DEFAULT true) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    SELECT CASE
        WHEN NOT COALESCE(p_has_row, false) THEN 'unknown'
        WHEN lower(COALESCE(p_source, '')) IN ('x', 'twitter', 't.co', 'x.com', 'twitter.com')
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)(twitter\.com|x\.com|t\.co)$' THEN 'x'
        WHEN lower(COALESCE(p_source, '')) ~ 'linkedin|lnkd'
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)(linkedin\.com|lnkd\.in)$' THEN 'linkedin'
        WHEN lower(COALESCE(p_source, '')) ~ '(mcp|claude|anthropic|smithery|glama|pulsemcp)'
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)(claude\.ai|anthropic\.com|smithery\.ai|glama\.ai|mcp\.so|pulsemcp\.com|modelcontextprotocol\.io|mcpservers\.org)$' THEN 'mcp_directory'
        WHEN lower(COALESCE(p_source, '')) IN ('google', 'google.com')
             OR lower(COALESCE(p_referrer_host, '')) ~ '(^|\.)google\.[a-z.]+$' THEN 'google'
        WHEN NULLIF(btrim(COALESCE(p_referrer_host, '')), '') IS NOT NULL
             AND lower(p_referrer_host) !~ '(^|\.)deployvera\.com$' THEN 'other_referral'
        WHEN lower(COALESCE(p_source, 'direct')) NOT IN ('direct', '(direct)', '') THEN 'other_referral'
        ELSE 'direct'
    END;
$$;

-- 2) Ziyaretçi IP sınıflandırması (çekirdek). Kayıtlı kullanıcıya bağlı IP asla bot sayılmaz.
-- Sinyaller: BOT_UA, CRAWL_PATHS_ONLY, API_ONLY, HIGH_RATE (>1000 istek/gün), UNKNOWN_SINGLE_PATH, DATACENTER_NO_ENGAGEMENT.
-- geo_traffic_log 30 gün saklandığından yol/UA/hız sinyalleri en fazla son 30 günü görür; profil sinyalleri tüm geçmişi.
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
    gt AS (
        SELECT l.ip,
               count(*) AS reqs,
               count(*) FILTER (WHERE NOT analytics_is_crawl_path(l.path)) AS noncrawl_reqs,
               bool_or(analytics_is_bot_ua(l.user_agent)) AS bot_ua,
               (array_agg(DISTINCT l.path))[1:50] AS paths
        FROM geo_traffic_log l
        WHERE l.created_at >= p_since AND l.ip IN (SELECT v.ip FROM vp v)
        GROUP BY l.ip
    ),
    rate AS (
        SELECT x.ip, max(x.n) AS max_day
        FROM (SELECT l.ip, date_trunc('day', l.created_at) AS d, count(*) AS n
              FROM geo_traffic_log l
              WHERE l.created_at >= p_since AND l.ip IN (SELECT v.ip FROM vp v)
              GROUP BY 1, 2) x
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

-- 3) Büyüme raporu: tek çağrıda ziyaretçi (ham/gerçek), kayıt kalitesi, dönüşüm, huni, kaynak.
-- p_disposable: config/disposable-domains.js listesi (tek kaynak; alt alan adları da eşleşir).
CREATE OR REPLACE FUNCTION admin_growth_report(p_admin_id uuid, p_days integer DEFAULT 30, p_disposable text[] DEFAULT ARRAY[]::text[])
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    win_days integer := greatest(1, least(COALESCE(p_days, 30), 365));
    since_ts timestamptz := now() - make_interval(days => win_days);
    v_result jsonb;
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;

    WITH cls AS (SELECT * FROM analytics_visitor_classes(since_ts)),
    cls_flags AS (SELECT c.*, cardinality(c.signals) > 0 AS is_bot FROM cls c),
    sig_counts AS (
        SELECT s AS code, count(*)::int AS ips
        FROM cls_flags c, unnest(c.signals) s
        GROUP BY s ORDER BY count(*) DESC, s
    ),
    visitors AS (
        SELECT jsonb_build_object(
            'rawUniqueIps', count(*)::int,
            'estimatedRealIps', count(*) FILTER (WHERE NOT is_bot)::int,
            'excludedIps', count(*) FILTER (WHERE is_bot)::int,
            'linkedIps', count(*) FILTER (WHERE linked)::int,
            'rawUnknownCountryIps', count(*) FILTER (WHERE country_code = '??')::int,
            'realUnknownCountryIps', count(*) FILTER (WHERE country_code = '??' AND NOT is_bot)::int,
            'rawRequests', COALESCE(sum(requests), 0)::bigint,
            'botRequests', COALESCE(sum(requests) FILTER (WHERE is_bot), 0)::bigint,
            'signals', COALESCE((SELECT jsonb_agg(jsonb_build_object('code', code, 'ips', ips)) FROM sig_counts), '[]'::jsonb)
        ) AS j
        FROM cls_flags
    ),
    -- Pencerede açılan hesaplar ve kalite işaretleri (yönetici hesapları hariç).
    su AS (
        SELECT u.id, u.email, u.email_verified AS verified, u.created_at,
               analytics_email_domain(u.email) AS dom,
               CASE WHEN COALESCE(u.signup_ip, '') = '' THEN NULL
                    WHEN u.signup_ip LIKE '%:%' THEN split_part(u.signup_ip, ':', 1) || ':' || split_part(u.signup_ip, ':', 2) || ':' || split_part(u.signup_ip, ':', 3)
                    ELSE split_part(u.signup_ip, '.', 1) || '.' || split_part(u.signup_ip, '.', 2) || '.' || split_part(u.signup_ip, '.', 3) END AS subnet
        FROM users u
        WHERE u.role = 'user' AND u.status <> 'DELETED' AND u.created_at >= since_ts
    ),
    subnet_n AS (
        SELECT CASE WHEN u.signup_ip LIKE '%:%' THEN split_part(u.signup_ip, ':', 1) || ':' || split_part(u.signup_ip, ':', 2) || ':' || split_part(u.signup_ip, ':', 3)
                    ELSE split_part(u.signup_ip, '.', 1) || '.' || split_part(u.signup_ip, '.', 2) || '.' || split_part(u.signup_ip, '.', 3) END AS subnet,
               count(*)::int AS n
        FROM users u
        WHERE u.role = 'user' AND u.status <> 'DELETED' AND COALESCE(u.signup_ip, '') <> ''
        GROUP BY 1
    ),
    flagged AS (
        SELECT s.*,
               array_remove(ARRAY[
                   CASE WHEN NOT COALESCE(s.verified, false) THEN 'EMAIL_UNVERIFIED' END,
                   CASE WHEN s.dom IS NOT NULL AND EXISTS (
                            SELECT 1 FROM unnest(p_disposable) d WHERE s.dom = d OR s.dom LIKE '%.' || d) THEN 'DISPOSABLE_EMAIL' END,
                   CASE WHEN s.subnet IS NOT NULL AND (SELECT n FROM subnet_n sn WHERE sn.subnet = s.subnet) >= 3 THEN 'SAME_SUBNET_3PLUS' END,
                   CASE WHEN s.dom IS NOT NULL
                             AND s.dom NOT IN ('gmail.com','googlemail.com','outlook.com','hotmail.com','live.com','yahoo.com','icloud.com','me.com','yandex.com','yandex.ru','proton.me','protonmail.com','gmx.com','gmx.de','web.de','mail.ru','qq.com','163.com','126.com')
                             AND (SELECT count(*) FROM su o WHERE o.dom = s.dom AND abs(extract(epoch FROM (o.created_at - s.created_at))) <= 86400) >= 3
                        THEN 'BULK_EMAIL_DOMAIN' END,
                   CASE WHEN EXISTS (SELECT 1 FROM abuse_signal_events a WHERE a.user_id = s.id
                            AND (a.status = 'OPEN' OR (a.classification = 'MALICIOUS_SUSPECTED' AND a.status <> 'DISMISSED'))) THEN 'ABUSE_SIGNAL' END,
                   CASE WHEN s.dom IN ('deployvera.com','example.com','example.org','example.net','test.com')
                             OR lower(s.email) ~ '(^|[^a-z])(test|demo|dummy|noreply)([^a-z]|$)' THEN 'TEST_ACCOUNT' END
               ], NULL) AS reasons
        FROM su s
    ),
    enriched AS (
        SELECT f.*,
               (cardinality(f.reasons) = 0) AS is_quality,
               (EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = f.id AND d.status = 'LIVE')
                OR EXISTS (SELECT 1 FROM marketing_events me WHERE me.user_id = f.id AND me.event_name = 'first_deploy_succeeded')) AS activated,
               (EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = f.id AND d.custom_domain IS NOT NULL)
                OR EXISTS (SELECT 1 FROM services sv WHERE sv.user_id = f.id AND sv.status IN ('ACTIVE','PROVISIONING') AND sv.app_quota > 0
                           AND (SELECT count(*) FROM deployments d WHERE d.user_id = f.id AND d.status <> 'STOPPED') >= sv.app_quota)) AS limit_or_domain,
               (EXISTS (SELECT 1 FROM services sv WHERE sv.user_id = f.id AND sv.status IN ('ACTIVE','PROVISIONING')
                           AND sv.unit_price > 0 AND sv.is_trial IS NOT TRUE AND NOT COALESCE(sv.is_sandbox, false))
                OR EXISTS (SELECT 1 FROM invoices i WHERE i.user_id = f.id AND i.status = 'PAID' AND i.total > 0
                           AND NOT i.is_sandbox AND NOT i.is_free_discount)) AS paid,
               analytics_channel(ma.source, ma.medium, ma.referrer_host, ma.user_id IS NOT NULL) AS channel
        FROM flagged f LEFT JOIN marketing_attributions ma ON ma.user_id = f.id
    ),
    reason_counts AS (
        SELECT r AS code, count(*)::int AS users FROM enriched e, unnest(e.reasons) r GROUP BY r ORDER BY count(*) DESC, r
    ),
    flagged_domains AS (
        SELECT e.dom AS domain, count(*)::int AS users FROM enriched e
        WHERE 'DISPOSABLE_EMAIL' = ANY (e.reasons) OR 'BULK_EMAIL_DOMAIN' = ANY (e.reasons)
        GROUP BY e.dom ORDER BY count(*) DESC, e.dom LIMIT 8
    ),
    by_channel AS (
        SELECT channel, count(*)::int AS signups,
               count(*) FILTER (WHERE is_quality)::int AS quality,
               count(*) FILTER (WHERE is_quality AND activated)::int AS activated,
               count(*) FILTER (WHERE is_quality AND paid)::int AS paid
        FROM enriched GROUP BY channel ORDER BY count(*) DESC, channel
    ),
    totals AS (
        SELECT count(*)::int AS signups,
               count(*) FILTER (WHERE verified)::int AS verified,
               count(*) FILTER (WHERE is_quality)::int AS quality,
               count(*) FILTER (WHERE NOT is_quality)::int AS flagged,
               count(*) FILTER (WHERE is_quality AND activated)::int AS activated,
               count(*) FILTER (WHERE is_quality AND activated AND limit_or_domain)::int AS limit_or_domain,
               count(*) FILTER (WHERE is_quality AND paid)::int AS paid
        FROM enriched
    )
    SELECT jsonb_build_object(
        'days', win_days,
        'visitors', (SELECT j FROM visitors),
        'signups', jsonb_build_object(
            'total', t.signups, 'verified', t.verified, 'quality', t.quality, 'flagged', t.flagged,
            'reasons', COALESCE((SELECT jsonb_agg(jsonb_build_object('code', code, 'users', users)) FROM reason_counts), '[]'::jsonb),
            'topFlaggedDomains', COALESCE((SELECT jsonb_agg(jsonb_build_object('domain', domain, 'users', users)) FROM flagged_domains), '[]'::jsonb)
        ),
        'funnelCounts', jsonb_build_object(
            'realVisitors', ((SELECT j FROM visitors) ->> 'estimatedRealIps')::int,
            'signups', t.signups, 'quality', t.quality, 'activated', t.activated,
            'limitOrDomain', t.limit_or_domain, 'paid', t.paid
        ),
        'channels', COALESCE((SELECT jsonb_agg(jsonb_build_object('channel', channel, 'signups', signups, 'quality', quality, 'activated', activated, 'paid', paid)) FROM by_channel), '[]'::jsonb)
    ) INTO v_result
    FROM totals t;

    RETURN v_result;
END;
$$;

-- 4) Ölçüm (davranış) durumu: sayfa neden boş? Onay sayısı yalnız hesaplı kullanıcılar için sunucuda tutulur;
-- anonim ziyaretçi onayı cihazdadır, sunucu sayamaz. Olay zamanı ve sayıları visitor_behavior_events'ten gelir.
CREATE OR REPLACE FUNCTION admin_measurement_status(p_admin_id uuid, p_policy_version text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF auth_user_role(p_admin_id) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'active administrator required' USING ERRCODE = '42501';
    END IF;
    RETURN (
        WITH latest AS (
            SELECT DISTINCT ON (c.user_id) c.user_id, c.choice, c.policy_version
            FROM product_measurement_consents c
            ORDER BY c.user_id, c.recorded_at DESC
        )
        SELECT jsonb_build_object(
            'policyVersion', p_policy_version,
            'accountConsentCurrent', (SELECT count(*) FROM latest WHERE choice = 'accepted' AND policy_version = p_policy_version)::int,
            'accountConsentNeedsRenewal', (SELECT count(*) FROM latest WHERE policy_version IS DISTINCT FROM p_policy_version)::int,
            'accountsWithAnyChoice', (SELECT count(*) FROM latest)::int,
            'lastEventAt', (SELECT max(occurred_at) FROM visitor_behavior_events),
            'events', (SELECT count(*) FROM visitor_behavior_events)::int,
            'sessions', (SELECT count(DISTINCT session_id) FROM visitor_behavior_events)::int
        )
    );
END;
$$;

-- 5) Yetkiler: iç fonksiyonlar yalnız sahip; yönetici sarmalayıcıları uygulama rolüne.
REVOKE ALL ON FUNCTION analytics_is_bot_ua(text), analytics_is_crawl_path(text), analytics_is_datacenter(text),
    analytics_email_domain(text), analytics_channel(text, text, text, boolean), analytics_visitor_classes(timestamptz)
    FROM PUBLIC, hosting_app;
REVOKE ALL ON FUNCTION admin_growth_report(uuid, integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_growth_report(uuid, integer, text[]) TO hosting_app;
REVOKE ALL ON FUNCTION admin_measurement_status(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_measurement_status(uuid, text) TO hosting_app;

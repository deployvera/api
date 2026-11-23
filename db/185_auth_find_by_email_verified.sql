-- 185 — auth_find_by_email yeniden email_verified döndürür.
-- 164 fonksiyonu zenginleştirirken email_verified sütununu düşürdü. password-reset.js
-- (requestReset) `user.email_verified !== true` olduğunda isteği sessizce reddettiği için
-- 2026-11-20'den beri HİÇBİR kullanıcıya şifre sıfırlama e-postası gitmedi. Gövde 164 ile aynıdır,
-- yalnız sona email_verified eklenir (dönüş tipi değiştiği için DROP + CREATE).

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
    landing_path text,
    email_verified boolean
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
        ma.landing_path::text AS landing_path,
        COALESCE(u.email_verified, false) AS email_verified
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

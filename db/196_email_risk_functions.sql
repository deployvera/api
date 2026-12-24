-- 196 — Geçici e-posta sıkılaştırması: kayıtta toplu alan adı koruması ve pazarlama postası alıcı riski.
-- signup_domain_count(domain, days): alan adından son N günde açılan hesap sayısı (yalnız sayı döner).
-- mail_recipient_risk(email, public_domains, days): pazarlama postası öncesi alıcı bayrakları (yalnız sunucu bağlamı).
-- Aynı /24 IP kuralı bilerek YOK: paylaşılan çıkış (iCloud Relay, WARP, CGNAT) gerçek kullanıcıları işaretler.
-- Hepsi yalnız okur; idempotenttir (CREATE OR REPLACE). Geri almak: DROP FUNCTION iki fonksiyon için.

CREATE OR REPLACE FUNCTION signup_domain_count(p_domain text, p_days integer DEFAULT 7) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT count(*)::integer FROM users u
    WHERE u.role = 'user' AND u.status <> 'DELETED'
      AND u.created_at >= now() - make_interval(days => greatest(1, least(COALESCE(p_days, 7), 90)))
      AND lower(split_part(u.email::text, '@', 2)) = lower(btrim(COALESCE(p_domain, '')));
$$;

CREATE OR REPLACE FUNCTION mail_recipient_risk(p_email text, p_public_domains text[] DEFAULT ARRAY[]::text[], p_days integer DEFAULT 7)
RETURNS TABLE (user_found boolean, user_status text, email_verified boolean, same_domain integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    u record;
    dom text := lower(split_part(btrim(COALESCE(p_email, '')), '@', 2));
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'MAIL_RISK_SERVER_ONLY';
    END IF;
    SELECT x.id, x.status::text AS status, x.email_verified AS verified, x.created_at
      INTO u FROM users x WHERE lower(x.email::text) = lower(btrim(p_email)) LIMIT 1;
    IF NOT FOUND THEN
        RETURN QUERY SELECT false, NULL::text, NULL::boolean, 0;
        RETURN;
    END IF;
    RETURN QUERY SELECT
        true, u.status, u.verified,
        CASE WHEN dom = '' OR dom = ANY(p_public_domains) THEN 0 ELSE
            (SELECT count(*)::integer FROM users o WHERE o.role = 'user' AND o.status <> 'DELETED'
                AND lower(split_part(o.email::text, '@', 2)) = dom
                AND abs(extract(epoch FROM (o.created_at - u.created_at))) <= p_days * 86400) END;
END;
$$;

REVOKE ALL ON FUNCTION signup_domain_count(text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION mail_recipient_risk(text, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION signup_domain_count(text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION mail_recipient_risk(text, text[], integer) TO hosting_app;

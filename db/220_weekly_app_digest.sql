-- 220 — Haftalık "uygulaman bu hafta" özeti (kullanıcının KENDİ başarısı hakkında tek e-posta).
-- Kaynaklar: deployment_traffic_ips (db/164, uç trafiği: ziyaretçi = başarılı yanıt (2xx/3xx) alan benzersiz IP) ve
-- deployment_events (başarılı DEPLOY). Çalışma süresi/olay ölçümü yoktur, ziyaretçi dışında uydurma sayı üretilmez.
-- Tekillik: (user_id, iso_week). "İlk ziyaretçi" satırı proje başına bir kez (weekly_digest_first_visitors).
-- Bütün tablolar RLS açık ve yalnız SECURITY DEFINER fonksiyonlarla (yalnız sunucu) erişilir.

CREATE TABLE IF NOT EXISTS weekly_app_digests (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    iso_week text NOT NULL CHECK (iso_week ~ '^[0-9]{4}-W[0-9]{2}$'),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    sent_at timestamptz,
    outcome text,
    PRIMARY KEY (user_id, iso_week)
);

CREATE TABLE IF NOT EXISTS weekly_digest_first_visitors (
    deployment_id uuid PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT NOW()
);

ALTER TABLE weekly_app_digests ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekly_digest_first_visitors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE weekly_app_digests, weekly_digest_first_visitors FROM PUBLIC;

-- Hesapları bu ISO hafta için atomik ayırır. Uygunluk freemium upsell ile aynı izin kapılarını kullanır
-- (auth_mail_suppressions + newsletter_opt_outs); ek olarak en az bir LIVE proje gerekir.
CREATE OR REPLACE FUNCTION claim_weekly_app_digests(p_iso_week text, p_limit integer DEFAULT 20)
RETURNS TABLE (
    recipient_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    on_free_plan boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'WEEKLY_DIGEST_SERVER_ONLY';
    END IF;
    IF p_iso_week IS NULL OR p_iso_week !~ '^[0-9]{4}-W[0-9]{2}$' THEN
        RAISE EXCEPTION 'WEEKLY_DIGEST_BAD_WEEK';
    END IF;

    RETURN QUERY
    WITH candidates AS (
        SELECT
            u.id,
            u.email::text AS email,
            u.name::text AS name,
            COALESCE(
                NULLIF(lower(trim(u.preferred_language)), ''),
                CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END
            ) AS lang,
            NOT EXISTS (
                SELECT 1 FROM services s
                WHERE s.user_id = u.id AND s.plan_id <> 'container-free' AND s.status <> 'TERMINATED'
                  AND NOT COALESCE(s.is_sandbox, false)
            ) AS free_plan
        FROM users u
        WHERE u.role = 'user'
          AND u.status = 'ACTIVE'
          AND u.email_verified IS TRUE
          AND EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = u.id AND d.status = 'LIVE')
          AND NOT EXISTS (SELECT 1 FROM weekly_app_digests w WHERE w.user_id = u.id AND w.iso_week = p_iso_week)
          AND NOT EXISTS (
              SELECT 1 FROM auth_mail_suppressions m
              WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
          )
          AND NOT EXISTS (
              SELECT 1 FROM newsletter_opt_outs o
              WHERE o.email = lower(btrim(u.email))
          )
        ORDER BY u.id
        LIMIT greatest(1, least(COALESCE(p_limit, 20), 50))
    ),
    claimed AS (
        INSERT INTO weekly_app_digests (user_id, iso_week, outcome)
        SELECT c.id, p_iso_week, 'CLAIMED' FROM candidates c
        ON CONFLICT (user_id, iso_week) DO NOTHING
        RETURNING user_id
    )
    SELECT c.id, c.email, c.name, c.lang, c.free_plan
    FROM candidates c
    JOIN claimed ON claimed.user_id = c.id;
END;
$$;

-- Kullanıcının LIVE projeleri için son 7 gün (dün dahil, bugün hariç) ve önceki 7 günün sayıları.
-- Ziyaretçi = o penceredeki benzersiz IP (yalnız 2xx/3xx alanlar). first_visitors: projenin tüm geçmişinde
-- bu pencereden önce hiç ziyaretçi yok ve daha önce bildirilmemiş.
CREATE OR REPLACE FUNCTION weekly_app_digest_data(p_user_id uuid)
RETURNS TABLE (
    deployment_id uuid,
    project_name text,
    live_domain text,
    custom_domain text,
    visitors_this integer,
    visitors_prev integer,
    deploys_this integer,
    first_visitors boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'WEEKLY_DIGEST_SERVER_ONLY';
    END IF;

    RETURN QUERY
    SELECT
        d.id,
        d.name::text,
        d.domain::text,
        d.custom_domain::text,
        COALESCE((
            SELECT COUNT(DISTINCT t.ip)::integer FROM deployment_traffic_ips t
            WHERE t.coolify_app_uuid = d.coolify_app_uuid
              AND t.day >= CURRENT_DATE - 7 AND t.day < CURRENT_DATE
              AND (t.status_2xx + t.status_3xx) > 0
        ), 0),
        COALESCE((
            SELECT COUNT(DISTINCT t.ip)::integer FROM deployment_traffic_ips t
            WHERE t.coolify_app_uuid = d.coolify_app_uuid
              AND t.day >= CURRENT_DATE - 14 AND t.day < CURRENT_DATE - 7
              AND (t.status_2xx + t.status_3xx) > 0
        ), 0),
        COALESCE((
            SELECT COUNT(*)::integer FROM deployment_events e
            WHERE e.deployment_id = d.id AND e.action = 'DEPLOY' AND e.status = 'FINISHED'
              AND e.created_at >= NOW() - INTERVAL '7 days'
        ), 0),
        (
            NOT EXISTS (SELECT 1 FROM weekly_digest_first_visitors f WHERE f.deployment_id = d.id)
            AND NOT EXISTS (
                SELECT 1 FROM deployment_traffic_ips t
                WHERE t.coolify_app_uuid = d.coolify_app_uuid AND t.day < CURRENT_DATE - 7
                  AND (t.status_2xx + t.status_3xx) > 0
            )
            AND EXISTS (
                SELECT 1 FROM deployment_traffic_ips t
                WHERE t.coolify_app_uuid = d.coolify_app_uuid
                  AND t.day >= CURRENT_DATE - 7 AND t.day < CURRENT_DATE
                  AND (t.status_2xx + t.status_3xx) > 0
            )
        )
    FROM deployments d
    WHERE d.user_id = p_user_id AND d.status = 'LIVE' AND d.coolify_app_uuid IS NOT NULL
    ORDER BY d.updated_at DESC NULLS LAST
    LIMIT 10;
END;
$$;

-- Sonucu yazar; yalnız gönderildiyse (SENT) "ilk ziyaretçi" projeleri bir kez bildirilmiş sayılır.
CREATE OR REPLACE FUNCTION record_weekly_app_digest_result(
    p_user_id uuid,
    p_iso_week text,
    p_outcome text,
    p_first_visitor_deployments uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'WEEKLY_DIGEST_SERVER_ONLY';
    END IF;
    UPDATE weekly_app_digests
       SET outcome = p_outcome,
           sent_at = CASE WHEN p_outcome = 'SENT' THEN NOW() ELSE sent_at END
     WHERE user_id = p_user_id AND iso_week = p_iso_week;
    IF p_outcome = 'SENT' AND COALESCE(array_length(p_first_visitor_deployments, 1), 0) > 0 THEN
        INSERT INTO weekly_digest_first_visitors (deployment_id, user_id)
        SELECT d.id, d.user_id FROM deployments d
        WHERE d.id = ANY (p_first_visitor_deployments) AND d.user_id = p_user_id
        ON CONFLICT (deployment_id) DO NOTHING;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION claim_weekly_app_digests(text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION weekly_app_digest_data(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_weekly_app_digest_result(uuid, text, text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_weekly_app_digests(text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION weekly_app_digest_data(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION record_weekly_app_digest_result(uuid, text, text, uuid[]) TO hosting_app;

-- 166 — Freemium -> Paid otomatik e-posta serisi (7. gün custom domain & 21. gün büyüme)
-- ve çalışma zamanı (docker top) adil güvenlik karantinası.

CREATE TABLE IF NOT EXISTS freemium_upsell_emails (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stage text NOT NULL CHECK (stage IN ('day7_custom_domain', 'day21_growth')),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    sent_at timestamptz,
    outcome text,
    PRIMARY KEY (user_id, stage)
);

ALTER TABLE freemium_upsell_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE freemium_upsell_emails FROM PUBLIC;

CREATE OR REPLACE FUNCTION claim_freemium_upsells(p_limit integer DEFAULT 20)
RETURNS TABLE (
    recipient_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    stage text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'FREEMIUM_UPSELL_SERVER_ONLY';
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
            CASE
                WHEN u.created_at <= NOW() - INTERVAL '21 days'
                     AND NOT EXISTS (SELECT 1 FROM freemium_upsell_emails f WHERE f.user_id = u.id AND f.stage = 'day21_growth')
                    THEN 'day21_growth'
                WHEN u.created_at <= NOW() - INTERVAL '7 days'
                     AND NOT EXISTS (SELECT 1 FROM freemium_upsell_emails f WHERE f.user_id = u.id AND f.stage = 'day7_custom_domain')
                    THEN 'day7_custom_domain'
                ELSE NULL
            END AS target_stage
        FROM users u
        WHERE u.role = 'user'
          AND u.status = 'ACTIVE'
          AND u.email_verified IS TRUE
          AND u.created_at <= NOW() - INTERVAL '7 days'
          AND EXISTS (
              SELECT 1 FROM services s
              WHERE s.user_id = u.id AND s.plan_id = 'container-free' AND s.status = 'ACTIVE'
                AND NOT COALESCE(s.is_sandbox, false)
          )
          AND NOT EXISTS (
              SELECT 1 FROM services s
              WHERE s.user_id = u.id AND s.plan_id <> 'container-free' AND s.status <> 'TERMINATED'
                AND NOT COALESCE(s.is_sandbox, false)
          )
          AND EXISTS (
              SELECT 1 FROM deployments d
              WHERE d.user_id = u.id AND d.status = 'LIVE'
          )
          AND NOT EXISTS (
              SELECT 1 FROM auth_mail_suppressions m
              WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
          )
          AND NOT EXISTS (
              SELECT 1 FROM newsletter_opt_outs o
              WHERE o.email = lower(btrim(u.email))
          )
    ),
    due AS (
        SELECT c.*
        FROM candidates c
        WHERE c.target_stage IS NOT NULL
        ORDER BY c.id
        LIMIT greatest(1, least(COALESCE(p_limit, 20), 50))
    ),
    claimed AS (
        INSERT INTO freemium_upsell_emails (user_id, stage, outcome)
        SELECT d.id, d.target_stage, 'CLAIMED'
        FROM due d
        ON CONFLICT (user_id, stage) DO NOTHING
        RETURNING user_id, stage
    )
    SELECT due.id, due.email, due.name, due.lang, due.target_stage
    FROM due
    JOIN claimed ON claimed.user_id = due.id AND claimed.stage = due.target_stage;
END;
$$;

CREATE OR REPLACE FUNCTION record_freemium_upsell_result(p_user_id uuid, p_stage text, p_outcome text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'FREEMIUM_UPSELL_SERVER_ONLY';
    END IF;
    UPDATE freemium_upsell_emails
    SET outcome = p_outcome,
        sent_at = CASE WHEN p_outcome = 'SENT' THEN NOW() ELSE sent_at END
    WHERE user_id = p_user_id AND stage = p_stage;
END;
$$;

-- Çalışan konteynerde şüpheli işlem tespitinde adil karantina:
-- İlk tespitte tüm kullanıcı hesabını kapatmak yerine sadece ilgili dağıtımı durdurur ve dış erişimi keser.
CREATE OR REPLACE FUNCTION runtime_quarantine_deployment(
    p_coolify_app_uuid text,
    p_rule text,
    p_reason text
)
RETURNS TABLE (
    deployment_id uuid,
    deployment_name text,
    user_id uuid,
    user_email text,
    user_name text,
    user_language text,
    service_id uuid,
    was_running boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    target_row RECORD;
    reason_msg text := left(regexp_replace(COALESCE(p_rule, 'RUNTIME_POLICY') || ': ' || COALESCE(p_reason, 'Şüpheli çalışma zamanı işlemi nedeniyle durduruldu.'), E'[\r\n]+', ' ', 'g'), 500);
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'RUNTIME_GUARD_SERVER_ONLY';
    END IF;

    SELECT d.id, d.name, d.user_id, d.service_id, d.status,
           u.email, u.name AS uname, u.role,
           COALESCE(
               NULLIF(lower(trim(u.preferred_language)), ''),
               CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END
           ) AS lang
    INTO target_row
    FROM deployments d
    JOIN users u ON u.id = d.user_id
    WHERE d.coolify_app_uuid = trim(COALESCE(p_coolify_app_uuid, ''))
    LIMIT 1;

    IF target_row.id IS NULL OR target_row.role = 'admin' THEN
        RETURN;
    END IF;

    UPDATE deployments
    SET status = 'STOPPED',
        auto_deploy = FALSE,
        exposure = 'PRIVATE',
        last_error = reason_msg,
        updated_at = NOW()
    WHERE id = target_row.id;

    RETURN QUERY SELECT
        target_row.id,
        target_row.name::text,
        target_row.user_id,
        target_row.email::text,
        target_row.uname::text,
        target_row.lang::text,
        target_row.service_id,
        (target_row.status IN ('LIVE', 'STARTING', 'BUILDING'))::boolean;
END;
$$;

REVOKE ALL ON FUNCTION claim_freemium_upsells(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_freemium_upsells(integer) TO hosting_app;

REVOKE ALL ON FUNCTION record_freemium_upsell_result(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_freemium_upsell_result(uuid, text, text) TO hosting_app;

REVOKE ALL ON FUNCTION runtime_quarantine_deployment(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime_quarantine_deployment(text, text, text) TO hosting_app;

-- 4) Kayıt olmadan önce visitor_ip_profiles'ta toplanan UTM/referrer/landing_path
-- parametrelerini kullanıcı kayıt/giriş yaptığında marketing_attributions ile eşle.
CREATE OR REPLACE FUNCTION trg_link_visitor_profile_on_user_ip()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_profile record;
    v_source text;
    v_medium text;
    v_campaign text;
    v_referrer text;
    v_landing text;
BEGIN
    UPDATE visitor_ip_profiles
    SET user_id = COALESCE(user_id, NEW.user_id),
        country_code = COALESCE(country_code, NEW.country_code),
        country_name = COALESCE(country_name, NEW.country_name),
        region = COALESCE(region, NEW.region),
        city = COALESCE(city, NEW.city),
        isp = COALESCE(isp, NEW.isp),
        last_seen_at = GREATEST(last_seen_at, NEW.last_seen_at)
    WHERE ip = NEW.ip
    RETURNING first_source, first_medium, first_campaign, first_referrer_host, landing_path, preferred_language
    INTO v_profile;

    IF FOUND AND NEW.user_id IS NOT NULL THEN
        v_source := NULLIF(trim(COALESCE(v_profile.first_source, '')), '');
        v_medium := NULLIF(trim(COALESCE(v_profile.first_medium, '')), '');
        v_campaign := NULLIF(trim(COALESCE(v_profile.first_campaign, '')), '');
        v_referrer := NULLIF(trim(COALESCE(v_profile.first_referrer_host, '')), '');
        v_landing := NULLIF(trim(COALESCE(v_profile.landing_path, '')), '');

        IF v_source IS NOT NULL OR v_medium IS NOT NULL OR v_campaign IS NOT NULL OR v_referrer IS NOT NULL OR v_landing IS NOT NULL THEN
            INSERT INTO marketing_attributions (user_id, source, medium, campaign, landing_path, referrer_host)
            VALUES (
                NEW.user_id,
                left(COALESCE(v_source, 'direct'), 200),
                left(COALESCE(v_medium, 'none'), 200),
                left(v_campaign, 200),
                left(v_landing, 500),
                left(v_referrer, 200)
            )
            ON CONFLICT (user_id) DO UPDATE SET
                source = CASE
                    WHEN marketing_attributions.source IS NULL OR marketing_attributions.source = 'direct'
                    THEN COALESCE(NULLIF(EXCLUDED.source, 'direct'), marketing_attributions.source)
                    ELSE marketing_attributions.source
                END,
                medium = CASE
                    WHEN marketing_attributions.medium IS NULL OR marketing_attributions.medium = 'none'
                    THEN COALESCE(NULLIF(EXCLUDED.medium, 'none'), marketing_attributions.medium)
                    ELSE marketing_attributions.medium
                END,
                campaign = COALESCE(marketing_attributions.campaign, EXCLUDED.campaign),
                landing_path = COALESCE(marketing_attributions.landing_path, EXCLUDED.landing_path),
                referrer_host = COALESCE(marketing_attributions.referrer_host, EXCLUDED.referrer_host);
        END IF;

        IF NULLIF(trim(COALESCE(v_profile.preferred_language, '')), '') IS NOT NULL THEN
            UPDATE users
            SET preferred_language = COALESCE(NULLIF(trim(preferred_language), ''), left(trim(v_profile.preferred_language), 16))
            WHERE id = NEW.user_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- Mevcut kullanıcılar için önceden ziyaretçi profilinde birikmiş parametreleri eşle.
INSERT INTO marketing_attributions (user_id, source, medium, campaign, landing_path, referrer_host)
SELECT DISTINCT ON (vp.user_id)
    vp.user_id,
    left(COALESCE(NULLIF(trim(vp.first_source), ''), 'direct'), 200),
    left(COALESCE(NULLIF(trim(vp.first_medium), ''), 'none'), 200),
    left(NULLIF(trim(vp.first_campaign), ''), 200),
    left(NULLIF(trim(vp.landing_path), ''), 500),
    left(NULLIF(trim(vp.first_referrer_host), ''), 200)
FROM visitor_ip_profiles vp
WHERE vp.user_id IS NOT NULL
  AND (
      NULLIF(trim(COALESCE(vp.first_source, '')), '') IS NOT NULL
      OR NULLIF(trim(COALESCE(vp.first_referrer_host, '')), '') IS NOT NULL
      OR NULLIF(trim(COALESCE(vp.landing_path, '')), '') IS NOT NULL
  )
ORDER BY vp.user_id, vp.first_seen_at ASC
ON CONFLICT (user_id) DO UPDATE SET
    source = CASE
        WHEN marketing_attributions.source IS NULL OR marketing_attributions.source = 'direct'
        THEN COALESCE(NULLIF(EXCLUDED.source, 'direct'), marketing_attributions.source)
        ELSE marketing_attributions.source
    END,
    medium = CASE
        WHEN marketing_attributions.medium IS NULL OR marketing_attributions.medium = 'none'
        THEN COALESCE(NULLIF(EXCLUDED.medium, 'none'), marketing_attributions.medium)
        ELSE marketing_attributions.medium
    END,
    campaign = COALESCE(marketing_attributions.campaign, EXCLUDED.campaign),
    landing_path = COALESCE(marketing_attributions.landing_path, EXCLUDED.landing_path),
    referrer_host = COALESCE(marketing_attributions.referrer_host, EXCLUDED.referrer_host);

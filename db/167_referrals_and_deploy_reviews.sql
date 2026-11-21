-- Migration 167:
-- 1) Dağıtım karantina kilidi (quarantined_at / quarantine_reason) — güvenlik ihlali
--    nedeniyle durdurulan projelerin kullanıcı veya git-push webhook ile yeniden başlatılmasını engeller.
-- 2) Arkadaşını Davet Et (%20 İndirim) sistemi: users.referral_code, referrals tablosu,
--    apply_referral_code, get_referral_summary, claim_referral_invite_prompts.
-- 3) İlk canlı dağıtım sonrası deneyim / yorum toplama: deployment_reviews tablosu,
--    get_user_review_status, submit_deployment_review, dismiss_deployment_review_prompt,
--    claim_first_deploy_review_mails, admin_list_deployment_reviews.

-- =====================================================================
-- 1) KARANTİNA KİLİDİ
-- =====================================================================
ALTER TABLE deployments
    ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS quarantine_reason TEXT;

UPDATE deployments
SET quarantined_at = COALESCE(quarantined_at, updated_at, NOW()),
    quarantine_reason = COALESCE(quarantine_reason, last_error),
    auto_deploy = FALSE,
    exposure = 'PRIVATE'
WHERE last_error LIKE 'RUNTIME_%'
  AND quarantined_at IS NULL;

DROP FUNCTION IF EXISTS runtime_quarantine_deployment(text, text, text);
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
    was_active boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    target_row record;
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
        quarantined_at = COALESCE(quarantined_at, NOW()),
        quarantine_reason = reason_msg,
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

-- =====================================================================
-- 2) ARKADAŞINI DAVET ET (%20 İNDİRİM)
-- =====================================================================
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referral_code TEXT,
    ADD COLUMN IF NOT EXISTS referred_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS referral_discount_percent NUMERIC(5, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS referral_invite_mail_sent_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_uidx
    ON users (referral_code) WHERE referral_code IS NOT NULL;

CREATE OR REPLACE FUNCTION generate_user_referral_code()
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN 'DV' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
END;
$$;

UPDATE users
SET referral_code = generate_user_referral_code()
WHERE referral_code IS NULL;

CREATE OR REPLACE FUNCTION trg_assign_referral_code()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.referral_code IS NULL OR trim(NEW.referral_code) = '' THEN
        NEW.referral_code := generate_user_referral_code();
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_assign_referral_code_trg ON users;
CREATE TRIGGER users_assign_referral_code_trg
    BEFORE INSERT ON users
    FOR EACH ROW EXECUTE FUNCTION trg_assign_referral_code();

CREATE TABLE IF NOT EXISTS referrals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    referrer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    referred_user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    referral_code TEXT NOT NULL,
    discount_percent NUMERIC(5, 2) NOT NULL DEFAULT 20,
    status TEXT NOT NULL DEFAULT 'REWARDED' CHECK (status IN ('PENDING', 'REWARDED')),
    rewarded_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS referrals_referrer_idx
    ON referrals (referrer_user_id, created_at DESC);

ALTER TABLE referrals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE referrals FROM PUBLIC;
DROP POLICY IF EXISTS referrals_owner_select ON referrals;
CREATE POLICY referrals_owner_select ON referrals FOR SELECT
    USING (referrer_user_id = app_current_user_id() OR referred_user_id = app_current_user_id());

CREATE OR REPLACE FUNCTION apply_referral_code(
    p_referred_user_id uuid,
    p_referral_code text
)
RETURNS TABLE (
    applied boolean,
    referrer_id uuid,
    referrer_email text,
    referrer_name text,
    referrer_language text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_code text := upper(trim(COALESCE(p_referral_code, '')));
    ref_row record;
BEGIN
    IF clean_code = '' OR p_referred_user_id IS NULL THEN
        RETURN;
    END IF;

    SELECT u.id, u.email, u.name,
           COALESCE(
               NULLIF(lower(trim(u.preferred_language)), ''),
               CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END
           ) AS lang
    INTO ref_row
    FROM users u
    WHERE upper(u.referral_code) = clean_code
      AND u.id <> p_referred_user_id
    LIMIT 1;

    IF ref_row.id IS NULL THEN
        RETURN;
    END IF;

    UPDATE users
    SET referred_by_user_id = COALESCE(referred_by_user_id, ref_row.id),
        referral_discount_percent = GREATEST(referral_discount_percent, 20)
    WHERE id = p_referred_user_id
      AND referred_by_user_id IS NULL;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    INSERT INTO referrals (referrer_user_id, referred_user_id, referral_code, discount_percent, status, rewarded_at)
    VALUES (ref_row.id, p_referred_user_id, clean_code, 20, 'REWARDED', NOW())
    ON CONFLICT (referred_user_id) DO NOTHING;

    UPDATE users
    SET referral_discount_percent = GREATEST(referral_discount_percent, 20)
    WHERE id = ref_row.id;

    RETURN QUERY SELECT
        TRUE,
        ref_row.id,
        ref_row.email::text,
        ref_row.name::text,
        ref_row.lang::text;
END;
$$;

CREATE OR REPLACE FUNCTION get_referral_summary(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    u_row record;
    total_invited integer := 0;
    rewarded_count integer := 0;
    recent jsonb := '[]'::jsonb;
BEGIN
    IF app_current_user_id() IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'FORBIDDEN';
    END IF;

    SELECT referral_code, referral_discount_percent, referred_by_user_id
    INTO u_row
    FROM users
    WHERE id = p_user_id;

    IF u_row.referral_code IS NULL THEN
        UPDATE users SET referral_code = generate_user_referral_code() WHERE id = p_user_id
        RETURNING referral_code, referral_discount_percent, referred_by_user_id INTO u_row;
    END IF;

    SELECT count(*)::int,
           count(*) FILTER (WHERE status = 'REWARDED')::int
    INTO total_invited, rewarded_count
    FROM referrals
    WHERE referrer_user_id = p_user_id;

    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO recent
    FROM (
        SELECT jsonb_build_object(
            'id', r.id,
            'emailMasked', regexp_replace(u.email, '(^.).*(@.*$)', '\1***\2'),
            'status', r.status,
            'discountPercent', r.discount_percent,
            'createdAt', r.created_at
        ) AS item
        FROM referrals r
        JOIN users u ON u.id = r.referred_user_id
        WHERE r.referrer_user_id = p_user_id
        ORDER BY r.created_at DESC
        LIMIT 10
    ) q;

    RETURN jsonb_build_object(
        'referralCode', u_row.referral_code,
        'discountPercent', COALESCE(u_row.referral_discount_percent, 0),
        'referredByUsed', u_row.referred_by_user_id IS NOT NULL,
        'totalInvited', total_invited,
        'rewardedCount', rewarded_count,
        'recentReferrals', recent
    );
END;
$$;

CREATE OR REPLACE FUNCTION claim_referral_invite_prompts(p_limit integer DEFAULT 20)
RETURNS TABLE (
    recipient_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    referral_code text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'SERVER_ONLY';
    END IF;

    RETURN QUERY
    WITH eligible AS (
        SELECT u.id
        FROM users u
        WHERE u.status = 'ACTIVE'
          AND u.role <> 'admin'
          AND u.referral_invite_mail_sent_at IS NULL
          AND u.created_at <= NOW() - INTERVAL '48 hours'
          AND EXISTS (
              SELECT 1 FROM deployments d
              WHERE d.user_id = u.id AND d.status = 'LIVE'
          )
        ORDER BY u.created_at ASC
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
        FOR UPDATE SKIP LOCKED
    ),
    marked AS (
        UPDATE users u
        SET referral_invite_mail_sent_at = NOW(),
            referral_code = COALESCE(u.referral_code, generate_user_referral_code())
        FROM eligible e
        WHERE u.id = e.id
        RETURNING u.id, u.email, u.name, u.preferred_language, u.signup_country_code, u.country, u.referral_code
    )
    SELECT
        m.id,
        m.email::text,
        m.name::text,
        COALESCE(
            NULLIF(lower(trim(m.preferred_language)), ''),
            CASE WHEN geo_normalize_country_code(COALESCE(m.signup_country_code, m.country)) = 'TR' THEN 'tr' ELSE 'en' END
        )::text,
        m.referral_code::text
    FROM marked m;
END;
$$;

-- =====================================================================
-- 3) İLK PROJE DENEYİM / YORUM TOPLAMA
-- =====================================================================
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS review_prompt_dismissed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS first_deploy_review_mail_sent_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS deployment_reviews (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    deployment_id UUID REFERENCES deployments(id) ON DELETE SET NULL,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment TEXT NOT NULL,
    allow_public BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE deployment_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE deployment_reviews FROM PUBLIC;
DROP POLICY IF EXISTS deployment_reviews_owner_all ON deployment_reviews;
CREATE POLICY deployment_reviews_owner_all ON deployment_reviews FOR ALL
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

CREATE OR REPLACE FUNCTION get_user_review_status(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    live_dep record;
    rev_row record;
    dismissed_at timestamptz;
BEGIN
    IF app_current_user_id() IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'FORBIDDEN';
    END IF;

    SELECT review_prompt_dismissed_at INTO dismissed_at FROM users WHERE id = p_user_id;

    SELECT d.id, d.name
    INTO live_dep
    FROM deployments d
    WHERE d.user_id = p_user_id
      AND d.status = 'LIVE'
    ORDER BY d.last_deployed_at ASC NULLS LAST, d.created_at ASC
    LIMIT 1;

    SELECT rating, comment, allow_public, created_at, updated_at
    INTO rev_row
    FROM deployment_reviews
    WHERE user_id = p_user_id
    LIMIT 1;

    RETURN jsonb_build_object(
        'eligible', live_dep.id IS NOT NULL,
        'hasLiveDeployment', live_dep.id IS NOT NULL,
        'firstDeploymentId', live_dep.id,
        'firstDeploymentName', live_dep.name,
        'dismissed', dismissed_at IS NOT NULL,
        'review', CASE WHEN rev_row.rating IS NOT NULL THEN jsonb_build_object(
            'rating', rev_row.rating,
            'comment', rev_row.comment,
            'allowPublic', rev_row.allow_public,
            'createdAt', rev_row.created_at,
            'updatedAt', rev_row.updated_at
        ) ELSE NULL END
    );
END;
$$;

CREATE OR REPLACE FUNCTION submit_deployment_review(
    p_user_id uuid,
    p_deployment_id uuid,
    p_rating integer,
    p_comment text,
    p_allow_public boolean DEFAULT FALSE
)
RETURNS TABLE (
    review_id uuid,
    rating integer,
    comment text,
    allow_public boolean,
    user_email text,
    user_name text,
    deployment_name text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    clean_comment text := left(trim(COALESCE(p_comment, '')), 1500);
    dep_id uuid;
    dep_name text;
    u_email text;
    u_name text;
    r_id uuid;
BEGIN
    IF app_current_user_id() IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'FORBIDDEN';
    END IF;
    IF p_rating < 1 OR p_rating > 5 OR length(clean_comment) < 3 THEN
        RAISE EXCEPTION 'INVALID_REVIEW';
    END IF;

    SELECT d.id, d.name INTO dep_id, dep_name
    FROM deployments d
    WHERE d.user_id = p_user_id
      AND (p_deployment_id IS NULL OR d.id = p_deployment_id)
    ORDER BY (d.status = 'LIVE') DESC, d.created_at ASC
    LIMIT 1;

    INSERT INTO deployment_reviews (user_id, deployment_id, rating, comment, allow_public)
    VALUES (p_user_id, dep_id, p_rating, clean_comment, COALESCE(p_allow_public, FALSE))
    ON CONFLICT (user_id) DO UPDATE
        SET deployment_id = COALESCE(EXCLUDED.deployment_id, deployment_reviews.deployment_id),
            rating = EXCLUDED.rating,
            comment = EXCLUDED.comment,
            allow_public = EXCLUDED.allow_public,
            updated_at = NOW()
    RETURNING id INTO r_id;

    UPDATE users SET review_prompt_dismissed_at = NULL WHERE id = p_user_id
    RETURNING email, name INTO u_email, u_name;

    RETURN QUERY SELECT
        r_id,
        p_rating,
        clean_comment,
        COALESCE(p_allow_public, FALSE),
        u_email::text,
        u_name::text,
        dep_name::text;
END;
$$;

CREATE OR REPLACE FUNCTION dismiss_deployment_review_prompt(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS DISTINCT FROM p_user_id THEN
        RAISE EXCEPTION 'FORBIDDEN';
    END IF;
    UPDATE users SET review_prompt_dismissed_at = NOW() WHERE id = p_user_id;
END;
$$;

CREATE OR REPLACE FUNCTION claim_first_deploy_review_mails(p_limit integer DEFAULT 20)
RETURNS TABLE (
    recipient_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    deployment_name text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'SERVER_ONLY';
    END IF;

    RETURN QUERY
    WITH eligible AS (
        SELECT u.id,
               (SELECT d.name FROM deployments d
                WHERE d.user_id = u.id AND d.status = 'LIVE'
                ORDER BY d.last_deployed_at ASC NULLS LAST LIMIT 1) AS dep_name
        FROM users u
        WHERE u.status = 'ACTIVE'
          AND u.role <> 'admin'
          AND u.first_deploy_review_mail_sent_at IS NULL
          AND u.review_prompt_dismissed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM deployment_reviews dr WHERE dr.user_id = u.id)
          AND EXISTS (
              SELECT 1 FROM deployments d
              WHERE d.user_id = u.id
                AND d.status = 'LIVE'
                AND COALESCE(d.last_deployed_at, d.updated_at) <= NOW() - INTERVAL '1 hour'
          )
        ORDER BY u.created_at ASC
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
        FOR UPDATE SKIP LOCKED
    ),
    marked AS (
        UPDATE users u
        SET first_deploy_review_mail_sent_at = NOW()
        FROM eligible e
        WHERE u.id = e.id
        RETURNING u.id, u.email, u.name, u.preferred_language, u.signup_country_code, u.country, e.dep_name
    )
    SELECT
        m.id,
        m.email::text,
        m.name::text,
        COALESCE(
            NULLIF(lower(trim(m.preferred_language)), ''),
            CASE WHEN geo_normalize_country_code(COALESCE(m.signup_country_code, m.country)) = 'TR' THEN 'tr' ELSE 'en' END
        )::text,
        m.dep_name::text
    FROM marked m;
END;
$$;

CREATE OR REPLACE FUNCTION admin_list_deployment_reviews(p_limit integer DEFAULT 50)
RETURNS TABLE (
    id uuid,
    user_id uuid,
    user_email text,
    user_name text,
    deployment_name text,
    rating integer,
    comment text,
    allow_public boolean,
    created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT app_is_admin() THEN
        RAISE EXCEPTION 'ADMIN_ONLY';
    END IF;

    RETURN QUERY
    SELECT dr.id, dr.user_id, u.email::text, u.name::text, d.name::text,
           dr.rating, dr.comment, dr.allow_public, dr.created_at
    FROM deployment_reviews dr
    JOIN users u ON u.id = dr.user_id
    LEFT JOIN deployments d ON d.id = dr.deployment_id
    ORDER BY dr.created_at DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END;
$$;

REVOKE ALL ON FUNCTION runtime_quarantine_deployment(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime_quarantine_deployment(text, text, text) TO hosting_app;

REVOKE ALL ON FUNCTION apply_referral_code(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION apply_referral_code(uuid, text) TO hosting_app;

REVOKE ALL ON FUNCTION get_referral_summary(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_referral_summary(uuid) TO hosting_app;

REVOKE ALL ON FUNCTION claim_referral_invite_prompts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_referral_invite_prompts(integer) TO hosting_app;

REVOKE ALL ON FUNCTION get_user_review_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_user_review_status(uuid) TO hosting_app;

REVOKE ALL ON FUNCTION submit_deployment_review(uuid, uuid, integer, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_deployment_review(uuid, uuid, integer, text, boolean) TO hosting_app;

REVOKE ALL ON FUNCTION dismiss_deployment_review_prompt(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dismiss_deployment_review_prompt(uuid) TO hosting_app;

REVOKE ALL ON FUNCTION claim_first_deploy_review_mails(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_first_deploy_review_mails(integer) TO hosting_app;

REVOKE ALL ON FUNCTION admin_list_deployment_reviews(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_deployment_reviews(integer) TO hosting_app;

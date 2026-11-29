-- 204 — Kurucunun karşılama notu artık her yeni hesaba gider (sahip kararı: 2026-11-29).
-- 163'te proje oluşturmuş hesap SKIPPED_ACTIVE ile atlanıyordu; artık `active` aşamasıyla alınır ve
-- "ilk projen için teşekkürler, takılırsan yaz" metni gönderilir. Diğer aşamalar (`none` | `free` | `paid`)
-- ve atlama kuralları (etkin olmayan hesap, bastırılmış adres, 24 saatten eski kayıt) aynıdır.
-- Dönüş tipi değişmediği için CREATE OR REPLACE yeterlidir; yetkiler korunur, yine de açıkça yazılır.

CREATE OR REPLACE FUNCTION claim_onboarding_nudges(p_delay_minutes integer)
RETURNS TABLE (
    recipient_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    recipient_stage text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ONBOARDING_NUDGE_SERVER_ONLY';
    END IF;
    IF p_delay_minutes IS NULL OR p_delay_minutes < 5 OR p_delay_minutes > 1440 THEN
        RAISE EXCEPTION 'INVALID_ONBOARDING_NUDGE_DELAY';
    END IF;

    DELETE FROM onboarding_nudges WHERE verified_at < now() - interval '90 days';

    UPDATE onboarding_nudges SET attempted_at = now(), outcome = 'SKIPPED_STALE'
    WHERE attempted_at IS NULL AND verified_at < now() - interval '24 hours';

    RETURN QUERY
    WITH due AS (
        SELECT n.user_id FROM onboarding_nudges n
        WHERE n.attempted_at IS NULL
          AND n.verified_at <= now() - make_interval(mins => p_delay_minutes)
        ORDER BY n.verified_at
        LIMIT 20
        FOR UPDATE SKIP LOCKED
    ), judged AS (
        SELECT u.id,
            u.email::text AS email,
            u.name::text AS name,
            COALESCE(
                NULLIF(lower(trim(u.preferred_language)), ''),
                CASE WHEN geo_normalize_country_code(u.country) = 'TR' THEN 'tr' ELSE 'en' END
            ) AS lang,
            CASE
                WHEN EXISTS (SELECT 1 FROM deployments d WHERE d.user_id = u.id) THEN 'active'
                WHEN EXISTS (
                    SELECT 1 FROM services s
                    WHERE s.user_id = u.id AND s.plan_id <> 'container-free' AND s.status <> 'TERMINATED'
                ) THEN 'paid'
                WHEN EXISTS (
                    SELECT 1 FROM services s
                    WHERE s.user_id = u.id AND s.status <> 'TERMINATED'
                ) THEN 'free'
                ELSE 'none'
            END::text AS stage,
            CASE
                WHEN u.status <> 'ACTIVE' OR u.email_verified IS NOT TRUE THEN 'SKIPPED_INACTIVE'
                WHEN EXISTS (
                    SELECT 1 FROM auth_mail_suppressions m
                    WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
                ) OR EXISTS (
                    SELECT 1 FROM newsletter_opt_outs o WHERE o.email = lower(btrim(u.email))
                ) THEN 'SKIPPED_SUPPRESSED'
                ELSE 'CLAIMED'
            END AS verdict
        FROM due JOIN users u ON u.id = due.user_id
    ), marked AS (
        UPDATE onboarding_nudges n SET attempted_at = now(), outcome = judged.verdict
        FROM judged WHERE n.user_id = judged.id
        RETURNING n.user_id
    )
    SELECT judged.id, judged.email, judged.name, judged.lang, judged.stage
    FROM judged JOIN marked ON marked.user_id = judged.id
    WHERE judged.verdict = 'CLAIMED';
END;
$$;

REVOKE ALL ON FUNCTION claim_onboarding_nudges(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_onboarding_nudges(integer) TO hosting_app;

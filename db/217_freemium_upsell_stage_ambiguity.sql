-- 217 — claim_freemium_upsells: `column reference "stage" is ambiguous` düzeltmesi.
-- 166'daki fonksiyonun RETURNS TABLE (..., stage) çıktı değişkeni, `ON CONFLICT (user_id, stage)` ve `RETURNING user_id, stage`
-- ifadelerindeki tablo sütunuyla çakışıyordu; PL/pgSQL her çağrıda "ambiguous" hatası verdiği için upsell döngüsü hiç çalışmadı
-- (API günlüğü: `[freemium-upsell] döngü başarısız`). `#variable_conflict use_column` ile sütun adı kazanır.
-- Koruma: düzeltme yıllardır birikmiş hesapları bir anda e-postalamasın diye yalnızca son 60 günde açılmış hesaplar uygun sayılır.
-- 166 uygulanmış bir migration'dır, değiştirilmez; bu dosya yalnız CREATE OR REPLACE yapar (idempotent). İzinler korunur.
-- Geri almak: 166'daki tanımı yeniden CREATE OR REPLACE etmek (hata geri gelir).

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
#variable_conflict use_column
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
          AND u.created_at > NOW() - INTERVAL '60 days'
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

REVOKE ALL ON FUNCTION claim_freemium_upsells(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_freemium_upsells(integer) TO hosting_app;

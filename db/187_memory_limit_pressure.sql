-- 187 — RAM sınırına dayanan ücretsiz uygulama için tek seferlik uyarı + Starter önerisi.
-- Host'taki deployvera-memory-pressure-guard, bir hizmetin slice'ı 10 dk boyunca bellek baskısında
-- kalırsa (RAM'in >=%85'i dolu, PSI some avg60 >= %50) API konteynerinde
-- scripts/ops/memory-pressure-ingest.mjs'i çağırır; o da bu fonksiyonla alıcıyı TALEP eder ve
-- mevcut freemium upsell e-postasını `limit_pressure` aşamasıyla (5 dil) gönderir.
-- Yeniden başlatma yok; yalnız uyarı. Kullanıcı başına bir kez (freemium_upsell_emails PK).
-- Uygunluk diğer upsell'lerle aynı: aktif, doğrulanmış, yalnız ücretsiz konteyner hizmeti, bastırma/abonelikten
-- çıkma yok. Hesap yaşı şartı yok (sınıra dayanmak zaten somut bir ihtiyaç).
-- Geri almak: DROP FUNCTION claim_memory_limit_pressure(uuid, text); kısıtı 2 aşamaya döndürün.

ALTER TABLE freemium_upsell_emails DROP CONSTRAINT IF EXISTS freemium_upsell_emails_stage_check;
ALTER TABLE freemium_upsell_emails ADD CONSTRAINT freemium_upsell_emails_stage_check
    CHECK (stage IN ('day7_custom_domain', 'day21_growth', 'limit_pressure'));

CREATE OR REPLACE FUNCTION claim_memory_limit_pressure(p_service_id uuid, p_app_uuid text)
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
        RAISE EXCEPTION 'FREEMIUM_UPSELL_SERVER_ONLY';
    END IF;

    RETURN QUERY
    WITH candidate AS (
        SELECT
            u.id,
            u.email::text AS email,
            u.name::text AS name,
            COALESCE(
                NULLIF(lower(trim(u.preferred_language)), ''),
                CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END
            ) AS lang,
            (SELECT d.name::text FROM deployments d
             WHERE d.service_id = s.id AND d.coolify_app_uuid = p_app_uuid
             LIMIT 1) AS deployment_name
        FROM services s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = p_service_id
          AND s.plan_id = 'container-free'
          AND s.status = 'ACTIVE'
          AND NOT COALESCE(s.is_sandbox, false)
          AND u.role = 'user'
          AND u.status = 'ACTIVE'
          AND u.email_verified IS TRUE
          AND NOT EXISTS (
              SELECT 1 FROM services o
              WHERE o.user_id = u.id AND o.plan_id <> 'container-free' AND o.status <> 'TERMINATED'
                AND NOT COALESCE(o.is_sandbox, false)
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
    claimed AS (
        INSERT INTO freemium_upsell_emails (user_id, stage, outcome)
        SELECT c.id, 'limit_pressure', 'CLAIMED' FROM candidate c
        ON CONFLICT (user_id, stage) DO NOTHING
        RETURNING user_id
    )
    SELECT c.id, c.email, c.name, c.lang, c.deployment_name
    FROM candidate c JOIN claimed ON claimed.user_id = c.id;
END;
$$;

REVOKE ALL ON FUNCTION claim_memory_limit_pressure(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_memory_limit_pressure(uuid, text) TO hosting_app;

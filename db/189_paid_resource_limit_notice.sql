-- 189 — Ücretli planlarda kaynak sınırı uyarısı: bir üst paket önerisi, en üst paketteyse özel paket teklifi.
-- Tetik db/187-188 ile aynı host bekçisi (scripts/ops/memory-pressure-guard.sh); ücretsiz plan
-- claim_memory_limit_pressure ile, ücretli plan bu fonksiyonla talep edilir. Aynı kullanıcıya en erken
-- 7 günde bir (başarısız deneme 1 gün sonra). Bir üst paket: aynı kategoride, etkin, sort_order'ı daha büyük
-- en küçük CONTAINER planı; yoksa next_* alanları NULL döner (özel paket metni).
-- Geri almak: DROP FUNCTION claim_paid_resource_limit_notice(uuid, text); kısıtı 3 aşamaya döndürün.

ALTER TABLE freemium_upsell_emails DROP CONSTRAINT IF EXISTS freemium_upsell_emails_stage_check;
ALTER TABLE freemium_upsell_emails ADD CONSTRAINT freemium_upsell_emails_stage_check
    CHECK (stage IN ('day7_custom_domain', 'day21_growth', 'limit_pressure', 'paid_limit_pressure'));

CREATE OR REPLACE FUNCTION claim_paid_resource_limit_notice(p_service_id uuid, p_app_uuid text)
RETURNS TABLE (
    recipient_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    deployment_name text,
    current_plan_id text,
    current_plan_name jsonb,
    next_plan_id text,
    next_plan_name jsonb,
    next_cpu numeric,
    next_memory_mb integer,
    next_price_try numeric,
    next_price_usd numeric,
    next_price_eur numeric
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
             WHERE d.service_id = s.id AND d.coolify_app_uuid = p_app_uuid LIMIT 1) AS deployment_name,
            p.id::text AS plan_id,
            to_jsonb(p.name) AS plan_name,
            nx.id::text AS nx_id,
            to_jsonb(nx.name) AS nx_name,
            nx.cpu_limit AS nx_cpu,
            nx.memory_mb AS nx_mem,
            nx.monthly_price AS nx_try,
            nx.monthly_price_usd AS nx_usd,
            nx.monthly_price_eur AS nx_eur
        FROM services s
        JOIN plans p ON p.id = s.plan_id
        JOIN users u ON u.id = s.user_id
        LEFT JOIN LATERAL (
            SELECT n.* FROM plans n
            WHERE n.kind = p.kind AND n.category = p.category AND n.active IS TRUE
              AND n.sort_order > p.sort_order AND n.monthly_price > 0
            ORDER BY n.sort_order
            LIMIT 1
        ) nx ON TRUE
        WHERE s.id = p_service_id
          AND s.plan_id <> 'container-free'
          AND p.kind = 'CONTAINER'
          AND s.status = 'ACTIVE'
          AND NOT COALESCE(s.is_sandbox, false)
          AND u.role = 'user'
          AND u.status = 'ACTIVE'
          AND u.email_verified IS TRUE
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
        SELECT c.id, 'paid_limit_pressure', 'CLAIMED' FROM candidate c
        ON CONFLICT (user_id, stage) DO UPDATE
            SET created_at = NOW(), outcome = 'CLAIMED', sent_at = NULL
            WHERE freemium_upsell_emails.created_at < NOW() - CASE
                WHEN freemium_upsell_emails.outcome = 'SENT' THEN INTERVAL '7 days'
                ELSE INTERVAL '1 day' END
        RETURNING user_id
    )
    SELECT c.id, c.email, c.name, c.lang, c.deployment_name,
           c.plan_id, c.plan_name, c.nx_id, c.nx_name, c.nx_cpu, c.nx_mem, c.nx_try, c.nx_usd, c.nx_eur
    FROM candidate c JOIN claimed ON claimed.user_id = c.id;
END;
$$;

REVOKE ALL ON FUNCTION claim_paid_resource_limit_notice(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_paid_resource_limit_notice(uuid, text) TO hosting_app;

-- 219 — Deneme bitmeden önce "değer özeti" e-postaları (bitişe ~4 gün ve ~1 gün kala).
-- Neden: deneme biten kullanıcı yalnızca genel bir yenileme faturası görüyor ve ödenmezse hizmet askıya alınıyordu;
-- deneme boyunca ne kazandığını (uygulamalar, canlı adresler, başarılı dağıtım sayısı) hiç görmüyordu.
-- Kapsam: yalnızca ACTIVE + is_trial hizmet, bitişe 4 günden az kalmış, en az bir (içe aktarılmamış) uygulaması olan,
-- doğrulanmış ve bastırma/bülten çıkış listelerinde olmayan hesap. Aynı hizmete aynı aşama en çok bir kez gider
-- (yalnız gönderim BAŞARISIZ olduysa en çok 3 deneme, denemeler arası en az 6 saat).
-- Sunucu tarafı tablo: RLS açık, politika yok, uygulama rolüne doğrudan yetki yok; erişim SECURITY DEFINER fonksiyonlarıyla.
-- Geri almak: DROP FUNCTION claim_trial_end_value_mails(integer), trial_end_value_summary(uuid),
--   record_trial_end_value_result(uuid, text, text); DROP TABLE trial_end_value_mails.

CREATE TABLE IF NOT EXISTS trial_end_value_mails (
    service_id uuid NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    stage text NOT NULL CHECK (stage IN ('days4', 'days1')),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    last_attempt_at timestamptz NOT NULL DEFAULT NOW(),
    attempts integer NOT NULL DEFAULT 1,
    sent_at timestamptz,
    outcome text,
    PRIMARY KEY (service_id, stage)
);

ALTER TABLE trial_end_value_mails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE trial_end_value_mails FROM PUBLIC;

CREATE OR REPLACE FUNCTION claim_trial_end_value_mails(p_limit integer DEFAULT 10)
RETURNS TABLE (
    out_service_id uuid,
    out_user_id uuid,
    out_email text,
    out_name text,
    out_language text,
    out_stage text,
    out_period_ends_at timestamptz,
    out_currency text,
    out_invoice_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'TRIAL_END_VALUE_SERVER_ONLY';
    END IF;

    RETURN QUERY
    WITH candidates AS (
        SELECT
            s.id AS service_id,
            u.id AS user_id,
            u.email::text AS email,
            u.name::text AS name,
            COALESCE(
                NULLIF(lower(trim(u.preferred_language)), ''),
                CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END
            ) AS lang,
            s.period_ends_at AS period_ends_at,
            s.currency::text AS currency,
            CASE
                WHEN s.period_ends_at <= NOW() + INTERVAL '1 day'
                     AND NOT EXISTS (
                         SELECT 1 FROM trial_end_value_mails t
                         WHERE t.service_id = s.id AND t.stage = 'days1'
                           AND (t.outcome IS DISTINCT FROM 'FAILED' OR t.attempts >= 3 OR t.last_attempt_at > NOW() - INTERVAL '6 hours'))
                    THEN 'days1'
                WHEN s.period_ends_at > NOW() + INTERVAL '1 day'
                     AND NOT EXISTS (
                         SELECT 1 FROM trial_end_value_mails t
                         WHERE t.service_id = s.id AND t.stage = 'days4'
                           AND (t.outcome IS DISTINCT FROM 'FAILED' OR t.attempts >= 3 OR t.last_attempt_at > NOW() - INTERVAL '6 hours'))
                    THEN 'days4'
                ELSE NULL
            END AS target_stage,
            (SELECT i.id FROM invoices i
              WHERE i.service_id = s.id AND i.status = 'UNPAID' AND i.period_start = s.period_ends_at
              ORDER BY i.issued_at DESC LIMIT 1) AS invoice_id
        FROM services s
        JOIN users u ON u.id = s.user_id
        WHERE s.status = 'ACTIVE'
          AND s.is_trial IS TRUE
          AND s.plan_id <> 'container-free'
          AND s.period_ends_at IS NOT NULL
          AND s.period_ends_at > NOW()
          AND s.period_ends_at <= NOW() + INTERVAL '4 days'
          AND u.role = 'user'
          AND u.status = 'ACTIVE'
          AND u.email_verified IS TRUE
          AND EXISTS (
              SELECT 1 FROM deployments d
              WHERE d.service_id = s.id AND NOT COALESCE(d.adopted, false)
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
        ORDER BY c.period_ends_at, c.service_id
        LIMIT greatest(1, least(COALESCE(p_limit, 10), 50))
    ),
    claimed AS (
        INSERT INTO trial_end_value_mails AS t (service_id, stage, outcome)
        SELECT d.service_id, d.target_stage, 'CLAIMED'
        FROM due d
        ON CONFLICT (service_id, stage) DO UPDATE
            SET outcome = 'CLAIMED', attempts = t.attempts + 1, last_attempt_at = NOW()
            WHERE t.outcome = 'FAILED' AND t.attempts < 3
        RETURNING t.service_id, t.stage
    )
    SELECT due.service_id, due.user_id, due.email, due.name, due.lang, due.target_stage,
           due.period_ends_at, due.currency, due.invoice_id
    FROM due
    JOIN claimed ON claimed.service_id = due.service_id AND claimed.stage = due.target_stage;
END;
$$;

-- Hizmetin değer özeti: uygulamalar (en çok 5), canlı adres alanları ve başarılı dağıtım sayısı.
-- Ziyaretçi sayısı BİLEREK yok: deployment_traffic_* bot/tarayıcı isteklerini ayırmaz, güvenilir bir ziyaretçi ölçüsü değil.
CREATE OR REPLACE FUNCTION trial_end_value_summary(p_service_id uuid)
RETURNS TABLE (
    app_name text,
    app_domain text,
    app_custom_domain text,
    app_exposure text,
    app_status text,
    app_deploys bigint,
    total_apps bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'TRIAL_END_VALUE_SERVER_ONLY';
    END IF;

    RETURN QUERY
    SELECT d.name::text, d.domain::text, d.custom_domain::text, d.exposure::text, d.status::text,
           (SELECT count(*) FROM deployment_events e
             WHERE e.deployment_id = d.id AND e.action = 'DEPLOY' AND e.status = 'FINISHED'),
           count(*) OVER ()
    FROM deployments d
    WHERE d.service_id = p_service_id AND NOT COALESCE(d.adopted, false)
    ORDER BY d.created_at ASC
    LIMIT 5;
END;
$$;

CREATE OR REPLACE FUNCTION record_trial_end_value_result(p_service_id uuid, p_stage text, p_outcome text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'TRIAL_END_VALUE_SERVER_ONLY';
    END IF;
    UPDATE trial_end_value_mails
    SET outcome = p_outcome,
        sent_at = CASE WHEN p_outcome = 'SENT' THEN NOW() ELSE sent_at END
    WHERE service_id = p_service_id AND stage = p_stage;
END;
$$;

REVOKE ALL ON FUNCTION claim_trial_end_value_mails(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION trial_end_value_summary(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_trial_end_value_result(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_trial_end_value_mails(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION trial_end_value_summary(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION record_trial_end_value_result(uuid, text, text) TO hosting_app;

-- 255 — Ücretsiz (hediye) hizmet: özel süre, bildirimli geri alma, süre sonunda ücretli aboneliğe geçiş.
--
-- Önceki davranış: hediye yalnız MONTH/YEAR/LIFETIME verilebiliyordu; geri alma hizmeti ANINDA askıya alıyordu;
-- süre dolunca da 24 saat sonra "bizimle iletişime geçin" denip hizmet kapatılıyordu.
-- Yeni davranış:
--   * Süre özel verilir: MONTHS (1-36 ay) ya da YEARS (1-3 yıl); eski değerler aynen çalışır.
--   * Geri alma, ücretsiz dönemi en geç 30 gün sonra bitecek şekilde kısaltır (kısaltır, asla uzatmaz); kim/ne zaman kaydedilir.
--   * Süre bitince (doğal ya da geri alınmış) hizmet liste fiyatıyla ücretli aboneliğe çevrilir; fatura mevcut yenileme
--     akışıyla kesilir, ödenmezse mevcut hatırlatma → askıya alma akışı işler. Otomatik tahsilat yoktur.
-- Dönem bitişi milisaniyeye yuvarlanır: JS Date mikrosaniyeyi kırpar, fatura period_start'ı ile services.period_ends_at
-- eşleşmezse billing_services_due her turda yinelenen fatura keserdi.
-- Geri alma: 239/050/083/235 tanımlarına dön; ADD COLUMN'lar zararsızdır.

ALTER TABLE services
    ADD COLUMN IF NOT EXISTS complimentary_revoked_at timestamptz,
    ADD COLUMN IF NOT EXISTS complimentary_revoked_by uuid,
    ADD COLUMN IF NOT EXISTS complimentary_revoke_notified_at timestamptz,
    ADD COLUMN IF NOT EXISTS complimentary_converted_at timestamptz;

-- Eski 5 argümanlı sürüm kalırsa 5 argümanlı çağrı belirsiz olurdu.
DROP FUNCTION IF EXISTS admin_grant_complimentary_service(uuid, uuid, text, text, text);
CREATE FUNCTION admin_grant_complimentary_service(
    p_admin_id uuid,
    p_user_id uuid,
    p_plan_id text,
    p_label text,
    p_duration text DEFAULT 'LIFETIME',
    p_amount integer DEFAULT NULL
)
RETURNS services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    selected_plan plans;
    result services;
    period_end timestamptz;
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'ACTIVE_USER_REQUIRED';
    END IF;
    IF p_duration NOT IN ('MONTH', 'YEAR', 'LIFETIME', 'MONTHS', 'YEARS') THEN
        RAISE EXCEPTION 'INVALID_GRANT_DURATION';
    END IF;
    IF p_duration IN ('MONTH', 'YEAR', 'LIFETIME') AND p_amount IS NOT NULL THEN
        RAISE EXCEPTION 'INVALID_GRANT_DURATION';
    END IF;
    IF p_duration = 'MONTHS' AND (p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 36) THEN
        RAISE EXCEPTION 'INVALID_GRANT_DURATION';
    END IF;
    IF p_duration = 'YEARS' AND (p_amount IS NULL OR p_amount NOT BETWEEN 1 AND 3) THEN
        RAISE EXCEPTION 'INVALID_GRANT_DURATION';
    END IF;
    IF length(trim(COALESCE(p_label, ''))) > 100 THEN
        RAISE EXCEPTION 'INVALID_SERVICE_LABEL';
    END IF;

    SELECT * INTO selected_plan FROM plans WHERE id = p_plan_id AND active = true;
    IF selected_plan.id IS NULL THEN RAISE EXCEPTION 'PLAN_NOT_FOUND'; END IF;

    period_end := date_trunc('milliseconds', CASE p_duration
        WHEN 'MONTH' THEN NOW() + interval '1 month'
        WHEN 'YEAR' THEN NOW() + interval '1 year'
        WHEN 'MONTHS' THEN NOW() + make_interval(months => p_amount)
        WHEN 'YEARS' THEN NOW() + make_interval(years => p_amount)
        ELSE NULL
    END);

    INSERT INTO services (
        user_id, plan_id, label, status, billing_cycle, unit_price, currency,
        cpu_limit, memory_mb, disk_gb, app_quota, discount_percent,
        is_complimentary_grant, started_at, period_ends_at
    ) VALUES (
        p_user_id, selected_plan.id, NULLIF(trim(COALESCE(p_label, '')), ''),
        'ACTIVE', CASE WHEN p_duration IN ('YEAR', 'YEARS') THEN 'YEARLY' ELSE 'MONTHLY' END,
        0, selected_plan.currency, selected_plan.cpu_limit, selected_plan.memory_mb,
        selected_plan.disk_gb, selected_plan.app_quota, 100,
        true, NOW(), period_end
    ) RETURNING * INTO result;

    RETURN result;
END;
$$;

-- Geri alma artık askıya almaz: ücretsiz dönemi en geç 30 gün sonrasına çeker. İkinci çağrı tarihi uzatmaz.
CREATE OR REPLACE FUNCTION admin_revoke_complimentary_service(p_admin_id uuid, p_service_id uuid)
RETURNS services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    target services;
    result services;
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;

    SELECT * INTO target FROM services WHERE id = p_service_id FOR UPDATE;
    IF target.id IS NULL THEN
        RAISE EXCEPTION 'SERVICE_NOT_FOUND';
    END IF;
    IF target.status = 'TERMINATED' THEN
        RAISE EXCEPTION 'SERVICE_TERMINATED';
    END IF;
    IF target.is_complimentary_grant IS NOT TRUE THEN
        RAISE EXCEPTION 'NOT_COMPLIMENTARY';
    END IF;
    IF target.status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'SERVICE_NOT_ACTIVE';
    END IF;

    UPDATE services
    SET period_ends_at = date_trunc('milliseconds',
            LEAST(COALESCE(period_ends_at, 'infinity'::timestamptz), NOW() + interval '30 days')),
        complimentary_revoked_at = COALESCE(complimentary_revoked_at, NOW()),
        complimentary_revoked_by = COALESCE(complimentary_revoked_by, p_admin_id),
        updated_at = NOW()
    WHERE id = p_service_id
    RETURNING * INTO result;
    RETURN result;
END;
$$;

-- Geri alma e-postası tek seferliktir: satırı ilk kapan gönderir (e-posta adresi de buradan gelir).
CREATE OR REPLACE FUNCTION complimentary_revoke_claim_notice(p_service_id uuid)
RETURNS TABLE (user_email text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE services s
    SET complimentary_revoke_notified_at = NOW()
    FROM users u
    WHERE s.id = p_service_id
      AND u.id = s.user_id
      AND s.complimentary_revoked_at IS NOT NULL
      AND s.complimentary_revoke_notified_at IS NULL
    RETURNING u.email::text;
$$;

-- E-posta gönderilemediyse hak geri verilir; yönetici geri almayı yeniden denediğinde mektup gider.
CREATE OR REPLACE FUNCTION complimentary_revoke_release_notice(p_service_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE services SET complimentary_revoke_notified_at = NULL WHERE id = p_service_id;
$$;

-- Süresi dolan (doğal ya da geri alınmış) hediye hizmetler: ücretli aboneliğe çevrilecekler.
-- Pilot ortak hizmetleri hariçtir; onlar complimentary_services_expired ile eskisi gibi kapanır.
CREATE OR REPLACE FUNCTION complimentary_services_to_convert()
RETURNS TABLE (id uuid, user_id uuid, user_email text, plan_id text, billing_cycle text, currency text)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id, u.email::text, s.plan_id::text, s.billing_cycle::text, s.currency::text
    FROM services s
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW()
      AND NOT EXISTS (SELECT 1 FROM design_partner_pilots dp WHERE dp.service_id = s.id);
$$;

-- Hizmeti liste fiyatlı ücretli aboneliğe çevirir (fiyatı JS katmanı katalogdan hesaplar). Kilit altında yeniden doğrular;
-- koşul bozulduysa satır döndürmez. Çevrilen hizmet billing_services_due kapsamına girer: fatura kesimi başarısız olsa bile
-- sonraki turda normal yenileme faturası kesilir.
CREATE OR REPLACE FUNCTION complimentary_service_convert(p_service_id uuid, p_unit_price numeric)
RETURNS SETOF services
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_unit_price IS NULL OR p_unit_price <= 0 THEN
        RAISE EXCEPTION 'INVALID_CONVERSION_PRICE';
    END IF;
    RETURN QUERY
    UPDATE services s
    SET unit_price = p_unit_price,
        discount_percent = 0,
        is_complimentary_grant = false,
        complimentary_converted_at = NOW(),
        period_ends_at = date_trunc('milliseconds', s.period_ends_at),
        updated_at = NOW()
    WHERE s.id = p_service_id
      AND s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW()
      AND NOT EXISTS (SELECT 1 FROM design_partner_pilots dp WHERE dp.service_id = s.id)
    RETURNING s.*;
END;
$$;

-- Yalnız pilot ortak hizmetleri (083'teki 0 günlük ek süre) ve durmamış veritabanı yeniden denemesi kalır.
CREATE OR REPLACE FUNCTION complimentary_services_expired()
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id FROM services s
    WHERE (s.status = 'ACTIVE' OR (s.status = 'SUSPENDED' AND EXISTS (
      SELECT 1 FROM managed_databases m WHERE m.service_id = s.id AND m.status <> 'STOPPED'
    )))
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW()
      AND EXISTS (SELECT 1 FROM design_partner_pilots dp WHERE dp.service_id = s.id);
$$;

-- Süre dolduktan sonra artık 24 saatlik "ek süre" yok (hizmet ücretli aboneliğe geçer): GRACE hatırlatması kalktı.
CREATE OR REPLACE FUNCTION complimentary_service_reminders_due()
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, label text,
    period_ends_at timestamptz, reminder_key text, days_remaining integer
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id, u.email::text,
           COALESCE(NULLIF(trim(s.label), ''), s.plan_id)::text,
           s.period_ends_at, phase.reminder_key,
           GREATEST(0, CEIL(EXTRACT(EPOCH FROM (s.period_ends_at - NOW())) / 86400))::integer
    FROM services s
    JOIN users u ON u.id = s.user_id
    CROSS JOIN LATERAL (
        SELECT CASE
            WHEN s.period_ends_at <= NOW() + interval '1 day' THEN 'D1'
            WHEN s.period_ends_at <= NOW() + interval '3 days' THEN 'D3'
            ELSE 'D7'
        END::text AS reminder_key
    ) phase
    WHERE s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + interval '7 days'
      AND s.period_ends_at > NOW()
      AND NOT EXISTS (
          SELECT 1 FROM complimentary_service_reminders r
          WHERE r.service_id = s.id AND r.reminder_key = phase.reminder_key
      );
$$;

-- Yönetici hizmet listesi: ücretsiz bitiş tarihini ve geri alma durumunu göstermek için iki sütun eklendi.
DROP FUNCTION IF EXISTS admin_list_services(integer, integer, text);
CREATE FUNCTION admin_list_services(
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0,
    p_status text DEFAULT NULL
)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, user_name text,
    plan_id text, plan_name jsonb, plan_kind text,
    label text, status text, billing_cycle text,
    unit_price numeric, currency text,
    started_at timestamptz, period_ends_at timestamptz, created_at timestamptz,
    deployment_count bigint, is_sandbox boolean,
    is_complimentary_grant boolean, complimentary_revoked_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT
        s.id, s.user_id, u.email::text,
        NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
        s.plan_id::text, p.name, p.kind::text,
        s.label::text, s.status::text, s.billing_cycle::text,
        s.unit_price, s.currency::text,
        s.started_at, s.period_ends_at, s.created_at,
        (SELECT count(*) FROM deployments d WHERE d.service_id = s.id),
        s.is_sandbox,
        s.is_complimentary_grant, s.complimentary_revoked_at
    FROM services s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE CASE
        WHEN p_status IS NULL THEN s.status <> 'TERMINATED'
        ELSE s.status = p_status
    END
    ORDER BY s.created_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

REVOKE ALL ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_revoke_complimentary_service(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_revoke_claim_notice(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_revoke_release_notice(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_services_to_convert() FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_service_convert(uuid, numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_services_expired() FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_service_reminders_due() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_services(integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_revoke_complimentary_service(uuid, uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_revoke_claim_notice(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_revoke_release_notice(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_services_to_convert() TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_service_convert(uuid, numeric) TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_services_expired() TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_service_reminders_due() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_services(integer, integer, text) TO hosting_app;

-- Ücretli ve yönetici bağışı dağıtımlarında özel alan adı benzersizliği.
CREATE UNIQUE INDEX IF NOT EXISTS deployments_custom_domain_lower_key
    ON deployments (lower(custom_domain))
    WHERE custom_domain IS NOT NULL;

-- Yönetici bağışı ticari satış değildir: fatura/ödeme kaydı oluşturma.
-- Süreli bağışlar dönem sonunda yenilenmez; billing job aşağıdaki ayrı
-- sorguyla kaynağı kapatır. LIFETIME bağışlarda period_ends_at NULL'dır.
CREATE OR REPLACE FUNCTION admin_grant_complimentary_service(
    p_admin_id uuid,
    p_user_id uuid,
    p_plan_id text,
    p_label text,
    p_duration text DEFAULT 'LIFETIME'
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
    IF p_duration NOT IN ('MONTH', 'YEAR', 'LIFETIME') THEN
        RAISE EXCEPTION 'INVALID_GRANT_DURATION';
    END IF;
    IF length(trim(COALESCE(p_label, ''))) > 100 THEN
        RAISE EXCEPTION 'INVALID_SERVICE_LABEL';
    END IF;

    SELECT * INTO selected_plan FROM plans WHERE id = p_plan_id AND active = true;
    IF selected_plan.id IS NULL THEN RAISE EXCEPTION 'PLAN_NOT_FOUND'; END IF;

    period_end := CASE p_duration
        WHEN 'MONTH' THEN NOW() + interval '1 month'
        WHEN 'YEAR' THEN NOW() + interval '1 year'
        ELSE NULL
    END;

    INSERT INTO services (
        user_id, plan_id, label, status, billing_cycle, unit_price, currency,
        cpu_limit, memory_mb, disk_gb, app_quota, discount_percent,
        is_complimentary_grant, started_at, period_ends_at
    ) VALUES (
        p_user_id, selected_plan.id, NULLIF(trim(COALESCE(p_label, '')), ''),
        'ACTIVE', CASE WHEN p_duration = 'YEAR' THEN 'YEARLY' ELSE 'MONTHLY' END,
        0, selected_plan.currency, selected_plan.cpu_limit, selected_plan.memory_mb,
        selected_plan.disk_gb, selected_plan.app_quota, 100,
        true, NOW(), period_end
    ) RETURNING * INTO result;

    RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION billing_services_due(p_lead_days integer DEFAULT 3)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, plan_id text, label text,
    billing_cycle text, unit_price numeric, currency text, period_ends_at timestamptz,
    is_trial boolean
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id, u.email::text, s.plan_id::text, s.label::text,
           s.billing_cycle::text, s.unit_price, s.currency::text, s.period_ends_at,
           s.is_trial
    FROM services s
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS NOT TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + (GREATEST(p_lead_days, 0) || ' days')::interval
      AND NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.service_id = s.id AND i.period_start = s.period_ends_at
      );
$$;

CREATE OR REPLACE FUNCTION complimentary_services_expired()
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id
    FROM services s
    WHERE s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      -- Bitişten sonra tam 24 saatlik ek süre.
      AND s.period_ends_at <= NOW() - interval '1 day';
$$;

CREATE TABLE IF NOT EXISTS complimentary_service_reminders (
    service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    reminder_key TEXT NOT NULL CHECK (reminder_key IN ('D7', 'D3', 'D1', 'GRACE')),
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (service_id, reminder_key)
);

REVOKE ALL ON complimentary_service_reminders FROM PUBLIC;
GRANT SELECT, INSERT ON complimentary_service_reminders TO hosting_app;

-- Günlük cron çalıştığında hizmet başına o anki en yakın eşiği döndürür:
-- 7, 3 ve 1 gün kala; süre dolunca da 24 saatlik ek süre bildirimi.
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
            WHEN s.period_ends_at <= NOW() THEN 'GRACE'
            WHEN s.period_ends_at <= NOW() + interval '1 day' THEN 'D1'
            WHEN s.period_ends_at <= NOW() + interval '3 days' THEN 'D3'
            ELSE 'D7'
        END::text AS reminder_key
    ) phase
    WHERE s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + interval '7 days'
      AND s.period_ends_at > NOW() - interval '1 day'
      AND NOT EXISTS (
          SELECT 1 FROM complimentary_service_reminders r
          WHERE r.service_id = s.id AND r.reminder_key = phase.reminder_key
      );
$$;

REVOKE ALL ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_services_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_services_expired() FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_service_reminders_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_grant_complimentary_service(uuid, uuid, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION billing_services_due(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_services_expired() TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_service_reminders_due() TO hosting_app;

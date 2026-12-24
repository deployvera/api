-- İlk üç doğrulanmış tasarım ortağı için tek seferlik 30 günlük pilot.
--
-- E-posta doğrulaması tek başına insan kanıtı değildir. Hak yalnızca:
--   * ACTIVE + doğrulanmış normal kullanıcıya,
--   * gerçek bir GitHub bağlantısı bulunan hesaba,
--   * proje/repo bilgisi girilerek,
--   * action-scoped re-auth geçmiş bir yönetici tarafından
-- verilir. Üç kişilik sınır advisory lock altında atomiktir.

CREATE TABLE IF NOT EXISTS design_partner_pilots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
    service_id UUID NOT NULL UNIQUE REFERENCES services(id) ON DELETE RESTRICT,
    approved_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    project_name TEXT NOT NULL,
    repo_url TEXT NOT NULL,
    stack TEXT,
    target_launch_date DATE,
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT design_partner_project_name_length CHECK (length(project_name) BETWEEN 2 AND 120),
    CONSTRAINT design_partner_repo_url_length CHECK (length(repo_url) BETWEEN 12 AND 500),
    CONSTRAINT design_partner_stack_length CHECK (stack IS NULL OR length(stack) <= 500),
    CONSTRAINT design_partner_exact_period CHECK (ends_at = starts_at + interval '30 days')
);

ALTER TABLE design_partner_pilots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON design_partner_pilots FROM PUBLIC;

CREATE OR REPLACE FUNCTION design_partner_pilot_status()
RETURNS TABLE (total integer, claimed integer, remaining integer)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT 3, count(*)::integer, GREATEST(0, 3 - count(*))::integer
    FROM design_partner_pilots;
$$;

CREATE OR REPLACE FUNCTION admin_list_design_partner_pilots()
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, github_login text,
    service_id uuid, project_name text, repo_url text, stack text,
    target_launch_date date, starts_at timestamptz, ends_at timestamptz,
    service_status text, created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT dp.id, dp.user_id, u.email::text, gh.github_login::text,
           dp.service_id, dp.project_name, dp.repo_url, dp.stack,
           dp.target_launch_date, dp.starts_at, dp.ends_at,
           s.status::text, dp.created_at
    FROM design_partner_pilots dp
    JOIN users u ON u.id = dp.user_id
    JOIN services s ON s.id = dp.service_id
    LEFT JOIN github_connections gh ON gh.user_id = dp.user_id
    ORDER BY dp.created_at ASC;
$$;

CREATE OR REPLACE FUNCTION admin_grant_design_partner_pilot(
    p_admin_id uuid,
    p_user_id uuid,
    p_project_name text,
    p_repo_url text,
    p_stack text DEFAULT NULL,
    p_target_launch_date date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    selected_plan plans;
    created_service services;
    created_pilot design_partner_pilots;
    pilot_start timestamptz := clock_timestamp();
    claimed_count integer;
BEGIN
    IF lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;

    -- Aynı anda iki yönetici isteği 3. koltuğu birlikte alamaz.
    PERFORM pg_advisory_xact_lock(hashtextextended('deployvera:design-partner-pilot:v1', 0));

    IF NOT EXISTS (
        SELECT 1 FROM users
        WHERE id = p_user_id AND role = 'user' AND status = 'ACTIVE' AND email_verified IS TRUE
    ) THEN
        RAISE EXCEPTION 'VERIFIED_ACTIVE_CUSTOMER_REQUIRED';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM github_connections WHERE user_id = p_user_id) THEN
        RAISE EXCEPTION 'GITHUB_CONNECTION_REQUIRED';
    END IF;
    IF EXISTS (SELECT 1 FROM services WHERE user_id = p_user_id) THEN
        RAISE EXCEPTION 'FIRST_SERVICE_REQUIRED';
    END IF;
    IF EXISTS (SELECT 1 FROM design_partner_pilots WHERE user_id = p_user_id) THEN
        RAISE EXCEPTION 'PILOT_ALREADY_GRANTED';
    END IF;
    IF length(trim(COALESCE(p_project_name, ''))) NOT BETWEEN 2 AND 120 THEN
        RAISE EXCEPTION 'INVALID_PROJECT_NAME';
    END IF;
    IF length(trim(COALESCE(p_repo_url, ''))) NOT BETWEEN 12 AND 500
       OR lower(trim(p_repo_url)) NOT LIKE 'https://github.com/%' THEN
        RAISE EXCEPTION 'INVALID_GITHUB_REPOSITORY';
    END IF;
    IF length(trim(COALESCE(p_stack, ''))) > 500 THEN
        RAISE EXCEPTION 'INVALID_STACK';
    END IF;

    SELECT count(*)::integer INTO claimed_count FROM design_partner_pilots;
    IF claimed_count >= 3 THEN RAISE EXCEPTION 'PILOT_FULL'; END IF;

    SELECT * INTO selected_plan FROM plans WHERE id = 'container-basic' AND active IS TRUE;
    IF selected_plan.id IS NULL THEN RAISE EXCEPTION 'PILOT_PLAN_UNAVAILABLE'; END IF;

    INSERT INTO services (
        user_id, plan_id, label, status, billing_cycle, unit_price, currency,
        cpu_limit, memory_mb, disk_gb, app_quota, discount_percent,
        is_complimentary_grant, is_trial, started_at, period_ends_at
    ) VALUES (
        p_user_id, selected_plan.id, trim(p_project_name), 'ACTIVE', 'MONTHLY', 0,
        selected_plan.currency, selected_plan.cpu_limit, selected_plan.memory_mb,
        selected_plan.disk_gb, selected_plan.app_quota, 100,
        true, false, pilot_start, pilot_start + interval '30 days'
    ) RETURNING * INTO created_service;

    INSERT INTO design_partner_pilots (
        user_id, service_id, approved_by, project_name, repo_url, stack,
        target_launch_date, starts_at, ends_at
    ) VALUES (
        p_user_id, created_service.id, p_admin_id, trim(p_project_name), trim(p_repo_url),
        NULLIF(trim(COALESCE(p_stack, '')), ''), p_target_launch_date,
        pilot_start, pilot_start + interval '30 days'
    ) RETURNING * INTO created_pilot;

    RETURN jsonb_build_object(
        'service', to_jsonb(created_service),
        'pilot', to_jsonb(created_pilot),
        'total', 3,
        'claimed', claimed_count + 1,
        'remaining', GREATEST(0, 2 - claimed_count)
    );
END;
$$;

-- Kayıt ekranını doldurup e-postasını hiç doğrulamayan boş hesapları siler.
-- Finansal/hizmet/destek izi olan hiçbir satır otomatik silinmez.
CREATE OR REPLACE FUNCTION cleanup_stale_unverified_users(p_cutoff timestamptz DEFAULT NOW() - interval '72 hours')
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    deleted_count integer;
BEGIN
    WITH candidates AS MATERIALIZED (
        SELECT u.id, lower(u.email)::text AS email
        FROM users u
        WHERE u.role = 'user'
          AND u.status = 'PENDING_VERIFICATION'
          AND u.email_verified IS FALSE
          AND u.created_at < p_cutoff
          AND NOT EXISTS (SELECT 1 FROM services s WHERE s.user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM payment_attempts pa WHERE pa.user_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.user_id = u.id)
    ), removed_subscriptions AS (
        DELETE FROM newsletter_subscribers ns
        USING candidates c
        WHERE lower(ns.email) = c.email AND ns.consent_source = 'REGISTRATION'
        RETURNING ns.id
    )
    DELETE FROM users u
    USING candidates c
    WHERE u.id = c.id;

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

-- Yönetim listesi varsayılan olarak gerçek, e-postası doğrulanmış müşteri
-- hesaplarını döndürür. Bekleyenler ayrı görünür; admin hesapları müşteri
-- sayılmaz.
CREATE OR REPLACE FUNCTION admin_list_users(
    p_limit integer DEFAULT 50,
    p_offset integer DEFAULT 0,
    p_search text DEFAULT NULL,
    p_scope text DEFAULT 'VERIFIED'
)
RETURNS TABLE (
    id uuid, email text, name text, surname text, role text, status text,
    email_verified boolean, phone_verified boolean,
    created_at timestamptz, service_count bigint, github_login text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text, u.role::text,
           u.status::text, u.email_verified, u.phone_verified, u.created_at,
           (SELECT count(*) FROM services s WHERE s.user_id = u.id),
           gh.github_login::text
    FROM users u
    LEFT JOIN github_connections gh ON gh.user_id = u.id
    WHERE (
        upper(COALESCE(p_scope, 'VERIFIED')) = 'ALL'
        OR (upper(COALESCE(p_scope, 'VERIFIED')) = 'PENDING'
            AND u.role = 'user' AND u.status = 'PENDING_VERIFICATION' AND u.email_verified IS FALSE)
        OR (upper(COALESCE(p_scope, 'VERIFIED')) = 'VERIFIED'
            AND u.role = 'user' AND u.email_verified IS TRUE AND u.status <> 'DELETED')
    )
      AND (p_search IS NULL
        OR u.email ILIKE '%' || p_search || '%'
        OR coalesce(u.name, '') ILIKE '%' || p_search || '%'
        OR coalesce(u.surname, '') ILIKE '%' || p_search || '%'
        OR coalesce(gh.github_login, '') ILIKE '%' || p_search || '%')
    ORDER BY u.created_at DESC
    LIMIT greatest(1, least(p_limit, 200)) OFFSET greatest(0, p_offset);
$$;

DROP FUNCTION IF EXISTS admin_counts();
CREATE FUNCTION admin_counts() RETURNS TABLE (
  users bigint, active_users bigint, pending_users bigint, suspended_users bigint, new_users_30d bigint,
  services bigint, active_services bigint, pending_services bigint,
  deployments bigint, live_deployments bigint, building_deployments bigint, failed_deployments bigint,
  invoices bigint, unpaid_invoices bigint, overdue_invoices bigint,
  revenue_month numeric, revenue_total numeric, outstanding numeric,
  revenue_month_usd numeric, revenue_total_usd numeric, outstanding_usd numeric,
  stale_pending_users bigint, pilot_claimed bigint, pilot_remaining bigint
) LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
SELECT
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status <> 'DELETED'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status='ACTIVE'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE AND status='PENDING_VERIFICATION'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND status='SUSPENDED'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS TRUE AND created_at >= NOW()-INTERVAL '30 days'),
  (SELECT count(*) FROM services WHERE status <> 'TERMINATED'),
  (SELECT count(*) FROM services WHERE status='ACTIVE'),
  (SELECT count(*) FROM services WHERE status IN ('PENDING','PROVISIONING')),
  (SELECT count(*) FROM deployments), (SELECT count(*) FROM deployments WHERE status='LIVE'),
  (SELECT count(*) FROM deployments WHERE status IN ('QUEUED','BUILDING','STARTING')),
  (SELECT count(*) FROM deployments WHERE status='FAILED'),
  (SELECT count(*) FROM invoices), (SELECT count(*) FROM invoices WHERE status='UNPAID'),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND due_at<NOW()),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='TRY' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='USD' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='USD'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND currency='USD'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE
     AND status='PENDING_VERIFICATION' AND created_at < NOW()-interval '72 hours'),
  (SELECT count(*) FROM design_partner_pilots),
  (SELECT GREATEST(0, 3-count(*)) FROM design_partner_pilots);
$$;

-- Genel 14 günlük self-servis denemeyi pilot süresince kapatıyoruz. Üç pilot
-- yalnız yukarıdaki yönetici onaylı fonksiyondan açılabilir.
UPDATE plans SET trial_days = NULL WHERE id = 'container-basic';

-- Tasarım ortağı hizmeti tam 30 gün dolduğunda kapatma kuyruğuna girer;
-- diğer yönetici bağışlarında mevcut 24 saatlik ek süre korunur.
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
      AND s.period_ends_at <= NOW() - CASE
          WHEN EXISTS (SELECT 1 FROM design_partner_pilots dp WHERE dp.service_id = s.id)
          THEN interval '0 days' ELSE interval '1 day' END;
$$;

REVOKE ALL ON FUNCTION design_partner_pilot_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_design_partner_pilots() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_grant_design_partner_pilot(uuid, uuid, text, text, text, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION cleanup_stale_unverified_users(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_users(integer, integer, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_counts() FROM PUBLIC;
REVOKE ALL ON FUNCTION complimentary_services_expired() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION design_partner_pilot_status() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_design_partner_pilots() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_grant_design_partner_pilot(uuid, uuid, text, text, text, date) TO hosting_app;
GRANT EXECUTE ON FUNCTION cleanup_stale_unverified_users(timestamptz) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_users(integer, integer, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_counts() TO hosting_app;
GRANT EXECUTE ON FUNCTION complimentary_services_expired() TO hosting_app;

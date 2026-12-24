-- 076 — Doğrulanmış müşterinin üç kontenjanlı tasarım ortağı pilotunu
-- yöneticiyi beklemeden alabilmesi. `approved_by` alanı burada onayı veren
-- kişi değil, hizmeti başlatan denetlenebilir aktördür.

CREATE OR REPLACE FUNCTION admin_grant_design_partner_pilot(
    p_admin_id uuid, p_user_id uuid, p_project_name text, p_repo_url text,
    p_stack text DEFAULT NULL, p_target_launch_date date DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    selected_plan plans;
    created_service services;
    created_pilot design_partner_pilots;
    pilot_start timestamptz := clock_timestamp();
    claimed_count integer;
BEGIN
    IF p_admin_id <> p_user_id
       AND lower(COALESCE((SELECT role FROM users WHERE id = p_admin_id), '')) <> 'admin' THEN
        RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('deployvera:design-partner-pilot:v1', 0));
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND role = 'user' AND status = 'ACTIVE' AND email_verified IS TRUE) THEN RAISE EXCEPTION 'VERIFIED_ACTIVE_CUSTOMER_REQUIRED'; END IF;
    IF NOT EXISTS (SELECT 1 FROM github_connections WHERE user_id = p_user_id) THEN RAISE EXCEPTION 'GITHUB_CONNECTION_REQUIRED'; END IF;
    IF EXISTS (SELECT 1 FROM services WHERE user_id = p_user_id) THEN RAISE EXCEPTION 'FIRST_SERVICE_REQUIRED'; END IF;
    IF EXISTS (SELECT 1 FROM design_partner_pilots WHERE user_id = p_user_id) THEN RAISE EXCEPTION 'PILOT_ALREADY_GRANTED'; END IF;
    IF length(trim(COALESCE(p_project_name, ''))) NOT BETWEEN 2 AND 120 THEN RAISE EXCEPTION 'INVALID_PROJECT_NAME'; END IF;
    IF length(trim(COALESCE(p_repo_url, ''))) NOT BETWEEN 12 AND 500 OR lower(trim(p_repo_url)) NOT LIKE 'https://github.com/%' THEN RAISE EXCEPTION 'INVALID_GITHUB_REPOSITORY'; END IF;
    IF length(trim(COALESCE(p_stack, ''))) > 500 THEN RAISE EXCEPTION 'INVALID_STACK'; END IF;
    SELECT count(*)::integer INTO claimed_count FROM design_partner_pilots;
    IF claimed_count >= 3 THEN RAISE EXCEPTION 'PILOT_FULL'; END IF;
    SELECT * INTO selected_plan FROM plans WHERE id = 'container-basic' AND active IS TRUE;
    IF selected_plan.id IS NULL THEN RAISE EXCEPTION 'PILOT_PLAN_UNAVAILABLE'; END IF;
    INSERT INTO services (user_id, plan_id, label, status, billing_cycle, unit_price, currency, cpu_limit, memory_mb, disk_gb, app_quota, discount_percent, is_complimentary_grant, is_trial, started_at, period_ends_at)
    VALUES (p_user_id, selected_plan.id, trim(p_project_name), 'ACTIVE', 'MONTHLY', 0, selected_plan.currency, selected_plan.cpu_limit, selected_plan.memory_mb, selected_plan.disk_gb, selected_plan.app_quota, 100, true, false, pilot_start, pilot_start + interval '30 days')
    RETURNING * INTO created_service;
    INSERT INTO design_partner_pilots (user_id, service_id, approved_by, project_name, repo_url, stack, target_launch_date, starts_at, ends_at)
    VALUES (p_user_id, created_service.id, p_admin_id, trim(p_project_name), trim(p_repo_url), NULLIF(trim(COALESCE(p_stack, '')), ''), p_target_launch_date, pilot_start, pilot_start + interval '30 days')
    RETURNING * INTO created_pilot;
    RETURN jsonb_build_object('service', to_jsonb(created_service), 'pilot', to_jsonb(created_pilot), 'total', 3, 'claimed', claimed_count + 1, 'remaining', GREATEST(0, 2 - claimed_count));
END;
$$;

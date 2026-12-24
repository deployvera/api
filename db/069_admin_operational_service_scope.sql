-- Yönetim panelinin operasyonel hizmet kapsamı.
--
-- TERMINATED satırlar faturalama ve denetim geçmişi için veritabanında
-- kalır; ancak yeniden yönetilemezler. Varsayılan hizmet listesinde ve
-- genel bakıştaki toplam hizmet sayısında görünmeleri aktif iş yükünü
-- olduğundan büyük gösteriyordu. Belirli bir durum açıkça istendiğinde
-- fonksiyon o durumu sorgulamaya devam eder; rutin liste yalnız devam eden
-- yaşam döngülerini döndürür.

CREATE OR REPLACE FUNCTION admin_list_services(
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
    deployment_count bigint
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT
        s.id, s.user_id, u.email::text,
        NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
        s.plan_id::text, p.name, p.kind::text,
        s.label::text, s.status::text, s.billing_cycle::text,
        s.unit_price, s.currency::text,
        s.started_at, s.period_ends_at, s.created_at,
        (SELECT count(*) FROM deployments d WHERE d.service_id = s.id)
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

REVOKE ALL ON FUNCTION admin_list_services(integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_services(integer, integer, text) TO hosting_app;

DROP FUNCTION IF EXISTS admin_counts();
CREATE FUNCTION admin_counts() RETURNS TABLE (
  users bigint, active_users bigint, pending_users bigint, suspended_users bigint, new_users_30d bigint,
  services bigint, active_services bigint, pending_services bigint,
  deployments bigint, live_deployments bigint, building_deployments bigint, failed_deployments bigint,
  invoices bigint, unpaid_invoices bigint, overdue_invoices bigint,
  revenue_month numeric, revenue_total numeric, outstanding numeric,
  revenue_month_usd numeric, revenue_total_usd numeric, outstanding_usd numeric
) LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
SELECT
  (SELECT count(*) FROM users), (SELECT count(*) FROM users WHERE status='ACTIVE'),
  (SELECT count(*) FROM users WHERE status='PENDING_VERIFICATION'), (SELECT count(*) FROM users WHERE status='SUSPENDED'),
  (SELECT count(*) FROM users WHERE created_at >= NOW()-INTERVAL '30 days'),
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
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND currency='USD');
$$;

REVOKE ALL ON FUNCTION admin_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_counts() TO hosting_app;

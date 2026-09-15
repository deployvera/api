-- Paketlerde Türkiye dışı müşteriler için yönetici tarafından belirlenen USD fiyatları.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS monthly_price_usd NUMERIC(10, 2);
ALTER TABLE plans ADD COLUMN IF NOT EXISTS yearly_price_usd NUMERIC(10, 2);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plans_usd_prices_nonnegative') THEN
    ALTER TABLE plans ADD CONSTRAINT plans_usd_prices_nonnegative CHECK (
      (monthly_price_usd IS NULL OR monthly_price_usd >= 0) AND
      (yearly_price_usd IS NULL OR yearly_price_usd >= 0)
    );
  END IF;
END $$;

DROP FUNCTION IF EXISTS admin_update_plan(text, numeric, numeric, boolean, numeric, integer, integer, integer);
CREATE FUNCTION admin_update_plan(
  p_plan_id text, p_monthly_price numeric, p_yearly_price numeric,
  p_monthly_price_usd numeric, p_yearly_price_usd numeric, p_active boolean,
  p_cpu_limit numeric DEFAULT NULL, p_memory_mb integer DEFAULT NULL,
  p_disk_gb integer DEFAULT NULL, p_app_quota integer DEFAULT NULL
) RETURNS plans LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE result plans;
BEGIN
  IF p_monthly_price < 0 OR p_yearly_price < 0 OR p_monthly_price_usd < 0 OR p_yearly_price_usd < 0 THEN
    RAISE EXCEPTION 'fiyat negatif olamaz';
  END IF;
  IF p_app_quota IS NOT NULL AND p_app_quota < 1 THEN RAISE EXCEPTION 'app_quota en az 1 olmalı'; END IF;
  UPDATE plans SET monthly_price=p_monthly_price, yearly_price=p_yearly_price,
    monthly_price_usd=p_monthly_price_usd, yearly_price_usd=p_yearly_price_usd,
    active=p_active, cpu_limit=p_cpu_limit, memory_mb=p_memory_mb, disk_gb=p_disk_gb,
    app_quota=COALESCE(p_app_quota, app_quota), updated_at=NOW()
  WHERE id=p_plan_id RETURNING * INTO result;
  IF result.id IS NULL THEN RAISE EXCEPTION 'plan bulunamadı: %', p_plan_id; END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION admin_update_plan(text,numeric,numeric,numeric,numeric,boolean,numeric,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_update_plan(text,numeric,numeric,numeric,numeric,boolean,numeric,integer,integer,integer) TO hosting_app;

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
  (SELECT count(*) FROM services), (SELECT count(*) FROM services WHERE status='ACTIVE'),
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

DROP FUNCTION IF EXISTS admin_revenue_months(integer);
CREATE FUNCTION admin_revenue_months(p_months integer DEFAULT 12)
RETURNS TABLE (month timestamptz, currency text, paid_total numeric, invoice_count bigint)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT date_trunc('month',i.paid_at), i.currency::text, COALESCE(sum(i.total),0), count(*)
  FROM invoices i WHERE i.status='PAID'
    AND i.paid_at>=date_trunc('month',NOW())-((GREATEST(p_months,1)-1)||' months')::interval
  GROUP BY 1,2 ORDER BY 1 DESC,2;
$$;
REVOKE ALL ON FUNCTION admin_revenue_months(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_revenue_months(integer) TO hosting_app;

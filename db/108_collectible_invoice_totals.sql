-- Old never-provisioned orders are not receivables once the service is cancelled.
UPDATE invoices i SET status='CANCELLED',cancelled_at=COALESCE(i.cancelled_at,NOW()),updated_at=NOW()
FROM services s WHERE i.service_id=s.id AND i.status='UNPAID' AND i.billing_kind='INITIAL'
 AND s.status IN ('CANCELLED','TERMINATED') AND s.started_at IS NULL;

CREATE OR REPLACE FUNCTION admin_counts() RETURNS TABLE (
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
  (SELECT count(*) FROM invoices), (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0),
  (SELECT count(*) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND due_at<NOW()),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='TRY' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND currency='TRY'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='USD' AND paid_at>=date_trunc('month',NOW())),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='PAID' AND currency='USD'),
  (SELECT COALESCE(sum(total),0) FROM invoices WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0 AND currency='USD'),
  (SELECT count(*) FROM users WHERE role='user' AND email_verified IS FALSE
     AND status='PENDING_VERIFICATION' AND created_at < NOW()-interval '72 hours'),
  (SELECT count(*) FROM design_partner_pilots),
  (SELECT GREATEST(0, 3-count(*)) FROM design_partner_pilots);
$$;

CREATE OR REPLACE FUNCTION admin_list_invoices(
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0,
    p_status text DEFAULT NULL
)
RETURNS TABLE (
    id uuid, number text, user_id uuid, user_email text,
    status text, currency text,
    subtotal numeric, tax_rate numeric, tax_amount numeric, total numeric,
    issued_at timestamptz, due_at timestamptz, paid_at timestamptz,
    service_id uuid, description text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT
        i.id, i.number::text, i.user_id, u.email::text,
        i.status::text, i.currency::text,
        i.subtotal, i.tax_rate, i.tax_amount, i.total,
        i.issued_at, i.due_at, i.paid_at,
        i.service_id,
        (SELECT il.description::text FROM invoice_lines il
          WHERE il.invoice_id = i.id ORDER BY il.sort_order, il.id LIMIT 1)
    FROM invoices i
    JOIN users u ON u.id = i.user_id
    WHERE (p_status IS NULL OR i.status = p_status)
    AND (p_status IS NOT NULL OR (i.status <> 'CANCELLED' AND i.cancelled_at IS NULL))
 AND (i.status <> 'UNPAID' OR (i.cancelled_at IS NULL AND i.total>0))
 ORDER BY i.issued_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

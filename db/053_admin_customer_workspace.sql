-- 053 — Yönetici için tek müşterinin operasyon görünümü.
--
-- Bu yüzey yalnız hosting_app rolüne açıktır; HTTP katmanı ayrıca yönetici
-- kilidi ve taze yeniden doğrulama ister. Hassas/sır niteliğindeki Coolify
-- kimlikleri, webhook özetleri ve ödeme tokenları bilinçli olarak dönmez.

CREATE OR REPLACE FUNCTION admin_user_workspace(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'services', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', s.id, 'user_id', s.user_id, 'user_email', u.email,
        'user_name', NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), ''),
        'plan_id', s.plan_id, 'plan_name', p.name, 'plan_kind', p.kind,
        'label', s.label, 'status', s.status, 'billing_cycle', s.billing_cycle,
        'unit_price', s.unit_price, 'currency', s.currency,
        'started_at', s.started_at, 'period_ends_at', s.period_ends_at,
        'created_at', s.created_at,
        'deployment_count', (SELECT count(*) FROM deployments d WHERE d.service_id = s.id)
      ) ORDER BY s.created_at DESC)
      FROM services s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN plans p ON p.id = s.plan_id
      WHERE s.user_id = p_user_id
    ), '[]'::jsonb),
    'deployments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', d.id, 'service_id', d.service_id, 'user_id', d.user_id,
        'user_email', u.email, 'name', d.name, 'repo_url', d.repo_url,
        'branch', d.branch, 'port', d.port, 'domain', d.domain,
        'custom_domain', d.custom_domain, 'status', d.status,
        'auto_deploy', d.auto_deploy, 'last_deployed_at', d.last_deployed_at,
        'last_error', d.last_error, 'created_at', d.created_at,
        'plan_id', s.plan_id, 'service_label', s.label,
        'source_provider', d.source_provider
      ) ORDER BY d.created_at DESC)
      FROM deployments d
      JOIN services s ON s.id = d.service_id
      JOIN users u ON u.id = d.user_id
      WHERE d.user_id = p_user_id
    ), '[]'::jsonb),
    'invoices', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', i.id, 'number', i.number, 'user_id', i.user_id,
        'user_email', u.email, 'status', i.status, 'currency', i.currency,
        'subtotal', i.subtotal, 'tax_rate', i.tax_rate,
        'tax_amount', i.tax_amount, 'total', i.total,
        'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at,
        'service_id', i.service_id,
        'description', (SELECT il.description FROM invoice_lines il
          WHERE il.invoice_id = i.id ORDER BY il.sort_order, il.id LIMIT 1)
      ) ORDER BY i.issued_at DESC)
      FROM invoices i JOIN users u ON u.id = i.user_id
      WHERE i.user_id = p_user_id
    ), '[]'::jsonb),
    'payments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', p.id, 'invoice_id', p.invoice_id, 'amount', p.amount,
        'currency', p.currency, 'method', p.method, 'provider', p.provider,
        'provider_ref', p.provider_ref, 'status', p.status,
        'paid_at', p.paid_at
      ) ORDER BY p.paid_at DESC)
      FROM payments p WHERE p.user_id = p_user_id
    ), '[]'::jsonb),
    'payment_attempts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', pa.id, 'invoice_id', pa.invoice_id, 'provider', pa.provider,
        'amount', pa.amount, 'currency', pa.currency, 'status', pa.status,
        'error_message', pa.error_message, 'created_at', pa.created_at,
        'completed_at', pa.completed_at
      ) ORDER BY pa.created_at DESC)
      FROM payment_attempts pa WHERE pa.user_id = p_user_id
    ), '[]'::jsonb),
    'logins', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', le.id, 'user_id', le.user_id, 'email', le.email,
        'success', le.success, 'reason', le.reason, 'ip', le.ip,
        'user_agent', le.user_agent, 'created_at', le.created_at
      ) ORDER BY le.created_at DESC)
      FROM (SELECT * FROM login_events WHERE user_id = p_user_id ORDER BY created_at DESC LIMIT 100) le
    ), '[]'::jsonb),
    'tickets', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', t.id, 'subject', t.subject, 'department', t.department,
        'priority', t.priority, 'status', t.status, 'service_id', t.service_id,
        'deployment_id', t.deployment_id, 'created_at', t.created_at,
        'updated_at', t.updated_at
      ) ORDER BY t.updated_at DESC)
      FROM tickets t WHERE t.user_id = p_user_id
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION admin_get_deployment_owner(p_deployment_id uuid)
RETURNS uuid
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT d.user_id FROM deployments d WHERE d.id = p_deployment_id;
$$;

REVOKE ALL ON FUNCTION admin_user_workspace(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_deployment_owner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_user_workspace(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_deployment_owner(uuid) TO hosting_app;

-- Yönetim panelinin liste uçları.
--
-- Hepsi SECURITY DEFINER: uygulama rolü (hosting_app) tablolara doğrudan
-- erişemiyor ve RLS "yalnızca kendi satırın" diyor. Yönetici bütün
-- müşterileri görmek zorunda, bu yüzden erişim RLS'i aşan dar bir yüzeyden
-- veriliyor. Yetki kontrolü uygulamada (requireAdminUnlocked) yapılıyor;
-- bu fonksiyonlar yalnızca hosting_app'e verilmiş durumda.

-- Tüm hizmetler: kim, ne zaman, hangi paketi almış.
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
    WHERE p_status IS NULL OR s.status = p_status
    ORDER BY s.created_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

-- Tüm dağıtımlar; p_live_only ile yalnızca yayında olanlar.
CREATE OR REPLACE FUNCTION admin_list_deployments(
    p_limit integer DEFAULT 100,
    p_offset integer DEFAULT 0,
    p_live_only boolean DEFAULT false
)
RETURNS TABLE (
    id uuid, service_id uuid, user_id uuid, user_email text,
    name text, repo_url text, branch text, port integer,
    domain text, status text, auto_deploy boolean,
    last_deployed_at timestamptz, last_error text, created_at timestamptz,
    plan_id text, service_label text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT
        d.id, d.service_id, s.user_id, u.email::text,
        d.name::text, d.repo_url::text, d.branch::text, d.port,
        d.domain::text, d.status::text, d.auto_deploy,
        d.last_deployed_at, d.last_error::text, d.created_at,
        s.plan_id::text, s.label::text
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    JOIN users u ON u.id = s.user_id
    WHERE NOT p_live_only OR d.status = 'LIVE'
    ORDER BY d.created_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

-- Tüm faturalar: hangi müşteri ne almış, ödedi mi.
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
    WHERE p_status IS NULL OR i.status = p_status
    ORDER BY i.issued_at DESC
    LIMIT GREATEST(p_limit, 0) OFFSET GREATEST(p_offset, 0);
$$;

-- Aylık ciro dökümü — son 12 ay, grafik/karşılaştırma için.
CREATE OR REPLACE FUNCTION admin_revenue_months(p_months integer DEFAULT 12)
RETURNS TABLE (month timestamptz, paid_total numeric, invoice_count bigint)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT date_trunc('month', i.paid_at), COALESCE(sum(i.total), 0), count(*)
    FROM invoices i
    WHERE i.status = 'PAID'
      AND i.paid_at >= date_trunc('month', NOW()) - ((GREATEST(p_months, 1) - 1) || ' months')::interval
    GROUP BY 1
    ORDER BY 1 DESC;
$$;

REVOKE ALL ON FUNCTION admin_list_services(integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_deployments(integer, integer, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_invoices(integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_revenue_months(integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION admin_list_services(integer, integer, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_deployments(integer, integer, boolean) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_invoices(integer, integer, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_revenue_months(integer) TO hosting_app;

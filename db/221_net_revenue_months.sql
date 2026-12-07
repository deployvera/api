-- 221 — Aylık gelir raporuna KDV ve tahmini Paddle komisyonu eklenir (net gelir).
-- Neden: paneldeki gelir, müşterinin ödediği brüt tutardı (KDV dahil); Paddle bakiyesi ise KDV ve komisyon sonrası net tutardır.
-- Eski admin_revenue_months aynen kalır (entegrasyon testleri ve olası eski istemciler için); yenisi yanına eklenir.
-- fee_estimate: Paddle'ın yayımlanmış %5 + 50 sent ücreti, yalnız USD ve EUR için (diğer para birimlerinde 0 = tahmin yok).
-- Ücret brüt toplam (KDV dahil) üzerinden alınır; gerçek tutar Paddle panelindeki bakiyedir, bu alan yön göstergesidir.

CREATE OR REPLACE FUNCTION admin_revenue_months_net(p_months integer DEFAULT 12)
RETURNS TABLE(month timestamptz, currency text, paid_total numeric, invoice_count bigint, tax_total numeric, fee_estimate numeric)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT t.month, t.currency,
         COALESCE(sum(t.total), 0),
         count(*),
         COALESCE(sum(t.tax_amount), 0),
         CASE WHEN t.currency IN ('USD', 'EUR')
              THEN round(COALESCE(sum(t.total), 0) * 0.05 + count(*) * 0.50, 2)
              ELSE 0 END
  FROM (
    SELECT date_trunc('month', i.paid_at) AS month, i.currency::text AS currency, i.total, i.tax_amount
    FROM invoices i
    WHERE i.status = 'PAID'
      AND NOT i.is_sandbox
      AND NOT i.is_free_discount
      AND i.total > 0
      AND i.paid_at >= date_trunc('month', NOW()) - ((GREATEST(p_months, 1) - 1) || ' months')::interval
  ) t
  GROUP BY t.month, t.currency
  ORDER BY t.month DESC, t.currency;
$$;

REVOKE ALL ON FUNCTION admin_revenue_months_net(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_revenue_months_net(integer) TO hosting_app;

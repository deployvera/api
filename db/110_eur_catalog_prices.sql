ALTER TABLE plans ADD COLUMN monthly_price_eur numeric(10,2), ADD COLUMN yearly_price_eur numeric(10,2);
ALTER TABLE plans ADD CONSTRAINT plans_eur_prices_nonnegative CHECK
 ((monthly_price_eur IS NULL OR monthly_price_eur>=0) AND (yearly_price_eur IS NULL OR yearly_price_eur>=0));
UPDATE plans SET monthly_price_eur=0,yearly_price_eur=0 WHERE id='container-free';
CREATE FUNCTION admin_set_plan_eur(p_id text,p_monthly numeric,p_yearly numeric) RETURNS plans
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE result plans;
BEGIN
 IF p_monthly<0 OR p_yearly<0 THEN RAISE EXCEPTION 'negative EUR price'; END IF;
 UPDATE plans SET monthly_price_eur=p_monthly,yearly_price_eur=p_yearly,updated_at=NOW() WHERE id=p_id RETURNING * INTO result;
 IF result.id IS NULL THEN RAISE EXCEPTION 'plan not found'; END IF;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION admin_set_plan_eur(text,numeric,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_set_plan_eur(text,numeric,numeric) TO hosting_app;
CREATE FUNCTION admin_eur_invoice_totals() RETURNS TABLE(revenue_month_eur numeric,revenue_total_eur numeric,outstanding_eur numeric)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT COALESCE(sum(total) FILTER(WHERE status='PAID' AND paid_at>=date_trunc('month',NOW())),0),
 COALESCE(sum(total) FILTER(WHERE status='PAID'),0),
 COALESCE(sum(total) FILTER(WHERE status='UNPAID' AND cancelled_at IS NULL AND total>0),0)
 FROM invoices WHERE currency='EUR';
$$;
REVOKE ALL ON FUNCTION admin_eur_invoice_totals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_eur_invoice_totals() TO hosting_app;

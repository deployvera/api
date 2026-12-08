
CREATE TABLE IF NOT EXISTS paddle_transactions (
    transaction_id        text PRIMARY KEY CHECK (transaction_id ~ '^txn_[a-z0-9]+$'),
    invoice_id            uuid REFERENCES invoices(id) ON DELETE SET NULL,
    paddle_invoice_id     text,
    paddle_invoice_number text,
    customer_id           text,
    subscription_id       text,
    status                text NOT NULL,
    origin                text,
    currency              char(3) NOT NULL,
    subtotal              numeric(14, 2) NOT NULL DEFAULT 0,
    discount              numeric(14, 2) NOT NULL DEFAULT 0,
    tax                   numeric(14, 2) NOT NULL DEFAULT 0,
    total                 numeric(14, 2) NOT NULL DEFAULT 0,
    fee                   numeric(14, 2),
    earnings              numeric(14, 2),
    payout_currency       char(3),
    payout_earnings       numeric(14, 2),
    billed_at             timestamptz,
    completed_at          timestamptz,
    is_sandbox            boolean NOT NULL DEFAULT false,
    synced_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS paddle_transactions_invoice_idx ON paddle_transactions (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS paddle_transactions_completed_idx ON paddle_transactions (completed_at DESC) WHERE status = 'completed';

ALTER TABLE paddle_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE paddle_transactions FROM PUBLIC, hosting_app;

CREATE OR REPLACE FUNCTION paddle_upsert_transaction(p jsonb)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_txn      text := p ->> 'transaction_id';
    v_status   text := p ->> 'status';
    v_sandbox  boolean := COALESCE((p ->> 'is_sandbox')::boolean, false);
    v_invoice  uuid;
    v_total    numeric(14, 2) := COALESCE((p ->> 'total')::numeric, 0);
    v_tax      numeric(14, 2) := COALESCE((p ->> 'tax')::numeric, 0);
    v_discount numeric(14, 2) := COALESCE((p ->> 'discount')::numeric, 0);
    v_number   text := NULLIF(p ->> 'paddle_invoice_number', '');
BEGIN
    IF v_txn IS NULL OR v_txn !~ '^txn_[a-z0-9]+$' THEN
        RAISE EXCEPTION 'PADDLE_TRANSACTION_INVALID';
    END IF;

    SELECT pay.invoice_id INTO v_invoice
    FROM payments pay
    WHERE pay.provider = 'paddle' AND pay.provider_ref = v_txn AND pay.voided_at IS NULL
    ORDER BY pay.created_at LIMIT 1;

    INSERT INTO paddle_transactions (
        transaction_id, invoice_id, paddle_invoice_id, paddle_invoice_number, customer_id, subscription_id,
        status, origin, currency, subtotal, discount, tax, total, fee, earnings, payout_currency, payout_earnings,
        billed_at, completed_at, is_sandbox, synced_at
    ) VALUES (
        v_txn, v_invoice, NULLIF(p ->> 'paddle_invoice_id', ''), v_number, NULLIF(p ->> 'customer_id', ''),
        NULLIF(p ->> 'subscription_id', ''), v_status, NULLIF(p ->> 'origin', ''), (p ->> 'currency')::char(3),
        GREATEST(v_total - v_tax, 0), v_discount, v_tax, v_total,
        (p ->> 'fee')::numeric, (p ->> 'earnings')::numeric, NULLIF(p ->> 'payout_currency', '')::char(3),
        (p ->> 'payout_earnings')::numeric, (p ->> 'billed_at')::timestamptz, (p ->> 'completed_at')::timestamptz,
        v_sandbox, now()
    )
    ON CONFLICT (transaction_id) DO UPDATE SET
        invoice_id = COALESCE(EXCLUDED.invoice_id, paddle_transactions.invoice_id),
        paddle_invoice_id = COALESCE(EXCLUDED.paddle_invoice_id, paddle_transactions.paddle_invoice_id),
        paddle_invoice_number = COALESCE(EXCLUDED.paddle_invoice_number, paddle_transactions.paddle_invoice_number),
        customer_id = COALESCE(EXCLUDED.customer_id, paddle_transactions.customer_id),
        subscription_id = COALESCE(EXCLUDED.subscription_id, paddle_transactions.subscription_id),
        status = EXCLUDED.status, origin = COALESCE(EXCLUDED.origin, paddle_transactions.origin),
        currency = EXCLUDED.currency, subtotal = EXCLUDED.subtotal, discount = EXCLUDED.discount,
        tax = EXCLUDED.tax, total = EXCLUDED.total,
        fee = COALESCE(EXCLUDED.fee, paddle_transactions.fee),
        earnings = COALESCE(EXCLUDED.earnings, paddle_transactions.earnings),
        payout_currency = COALESCE(EXCLUDED.payout_currency, paddle_transactions.payout_currency),
        payout_earnings = COALESCE(EXCLUDED.payout_earnings, paddle_transactions.payout_earnings),
        billed_at = COALESCE(EXCLUDED.billed_at, paddle_transactions.billed_at),
        completed_at = COALESCE(EXCLUDED.completed_at, paddle_transactions.completed_at),
        is_sandbox = EXCLUDED.is_sandbox, synced_at = now();

    IF v_invoice IS NOT NULL AND v_status = 'completed' AND NOT v_sandbox THEN
        UPDATE invoices
        SET external_number = COALESCE(v_number, external_number),
            subtotal = GREATEST(v_total - v_tax, 0),
            tax_amount = v_tax,
            total = v_total,
            discount_amount = v_discount,
            updated_at = now()
        WHERE id = v_invoice
          AND status = 'PAID'
          AND (external_number IS DISTINCT FROM COALESCE(v_number, external_number)
               OR total <> v_total OR tax_amount <> v_tax OR discount_amount <> v_discount);
    END IF;

    RETURN CASE WHEN v_invoice IS NULL THEN 'unlinked' ELSE 'linked' END;
END;
$$;

REVOKE ALL ON FUNCTION paddle_upsert_transaction(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_upsert_transaction(jsonb) TO hosting_app;

DROP FUNCTION IF EXISTS admin_revenue_months_net(integer);
CREATE FUNCTION admin_revenue_months_net(p_months integer DEFAULT 12)
RETURNS TABLE(
    month timestamptz, currency text, paid_total numeric, invoice_count bigint, tax_total numeric,
    fee_estimate numeric, fee_actual_count bigint, payout_currency text, payout_earnings numeric
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT t.month, t.currency,
         COALESCE(sum(t.total), 0),
         count(*),
         COALESCE(sum(t.tax), 0),
         round(COALESCE(sum(
           CASE WHEN t.fee IS NOT NULL THEN t.fee
                WHEN t.currency IN ('USD', 'EUR') THEN t.total * 0.05 + 0.50
                ELSE 0 END), 0), 2),
         count(t.fee),
         max(t.payout_currency),
         CASE WHEN count(t.payout_earnings) = count(*) THEN COALESCE(sum(t.payout_earnings), 0) END
  FROM (
    SELECT date_trunc('month', i.paid_at) AS month, i.currency::text AS currency, i.total,
           COALESCE(pt.tax, i.tax_amount) AS tax, pt.fee, pt.payout_currency::text AS payout_currency, pt.payout_earnings
    FROM invoices i
    LEFT JOIN paddle_transactions pt
           ON pt.invoice_id = i.id AND pt.status = 'completed' AND NOT pt.is_sandbox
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

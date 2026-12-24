-- 225 — Paddle iadeleri (adjustments): iade/chargeback Paddle'dan gelir, fatura ve gelir buna göre düşer.
-- Neden: admin "iade" düğmesi yalnız iyzico'yu çağırıyor, Paddle ödemesinde faturayı yerelde REFUNDED yapıp parayı iade etmiyordu;
-- Paddle'da yapılan iadeler de panele hiç yansımıyordu. Artık iade Paddle API'sinden açılır, onaylanınca (webhook ya da senkron) fatura kapanır.
-- Geri alma: DROP FUNCTION paddle_upsert_adjustment(jsonb), admin_invoice_paddle_transaction(uuid); DROP TABLE paddle_adjustments;
-- admin_revenue_months_net için 223'e bak.

CREATE TABLE IF NOT EXISTS paddle_adjustments (
    adjustment_id    text PRIMARY KEY CHECK (adjustment_id ~ '^adj_[a-z0-9]+$'),
    transaction_id   text NOT NULL CHECK (transaction_id ~ '^txn_[a-z0-9]+$'),
    invoice_id       uuid REFERENCES invoices(id) ON DELETE SET NULL,
    action           text NOT NULL,
    type             text,
    status           text NOT NULL,
    reason           text,
    currency         char(3) NOT NULL,
    subtotal         numeric(14, 2) NOT NULL DEFAULT 0,
    tax              numeric(14, 2) NOT NULL DEFAULT 0,
    total            numeric(14, 2) NOT NULL DEFAULT 0,
    fee              numeric(14, 2),
    earnings         numeric(14, 2),
    payout_currency  char(3),
    payout_earnings  numeric(14, 2),
    is_sandbox       boolean NOT NULL DEFAULT false,
    created_at       timestamptz,
    synced_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS paddle_adjustments_invoice_idx ON paddle_adjustments (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS paddle_adjustments_txn_idx ON paddle_adjustments (transaction_id);

ALTER TABLE paddle_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE paddle_adjustments FROM PUBLIC, hosting_app;

-- Faturanın Paddle işlem kimliği (iade Paddle'dan açılacaksa). Sandbox ödemesi için NULL döner.
CREATE OR REPLACE FUNCTION admin_invoice_paddle_transaction(p_invoice_id uuid)
RETURNS text
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT pay.provider_ref
    FROM payments pay
    JOIN invoices i ON i.id = pay.invoice_id
    WHERE pay.invoice_id = p_invoice_id
      AND pay.provider = 'paddle'
      AND pay.voided_at IS NULL
      AND pay.provider_ref ~ '^txn_[a-z0-9]+$'
      AND NOT i.is_sandbox
    ORDER BY pay.created_at
    LIMIT 1;
$$;
REVOKE ALL ON FUNCTION admin_invoice_paddle_transaction(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_invoice_paddle_transaction(uuid) TO hosting_app;

-- Tek bir Paddle iadesini yazar (mapAdjustment çıktısı). 'refunded' = fatura kapandı, 'recorded' = yalnız kayıt.
CREATE OR REPLACE FUNCTION paddle_upsert_adjustment(p jsonb)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_id       text := p ->> 'adjustment_id';
    v_txn      text := p ->> 'transaction_id';
    v_status   text := p ->> 'status';
    v_action   text := p ->> 'action';
    v_sandbox  boolean := COALESCE((p ->> 'is_sandbox')::boolean, false);
    v_invoice  uuid;
    v_inv_total numeric(14, 2);
    v_refunded numeric(14, 2);
BEGIN
    IF v_id IS NULL OR v_id !~ '^adj_[a-z0-9]+$' OR v_txn IS NULL OR v_txn !~ '^txn_[a-z0-9]+$' THEN
        RAISE EXCEPTION 'PADDLE_ADJUSTMENT_INVALID';
    END IF;

    SELECT COALESCE(
        (SELECT pt.invoice_id FROM paddle_transactions pt WHERE pt.transaction_id = v_txn AND pt.invoice_id IS NOT NULL),
        (SELECT pay.invoice_id FROM payments pay
          WHERE pay.provider = 'paddle' AND pay.provider_ref = v_txn AND pay.voided_at IS NULL
          ORDER BY pay.created_at LIMIT 1)
    ) INTO v_invoice;

    INSERT INTO paddle_adjustments (
        adjustment_id, transaction_id, invoice_id, action, type, status, reason, currency,
        subtotal, tax, total, fee, earnings, payout_currency, payout_earnings, is_sandbox, created_at, synced_at
    ) VALUES (
        v_id, v_txn, v_invoice, v_action, NULLIF(p ->> 'type', ''), v_status, NULLIF(p ->> 'reason', ''),
        (p ->> 'currency')::char(3),
        COALESCE((p ->> 'subtotal')::numeric, 0), COALESCE((p ->> 'tax')::numeric, 0), COALESCE((p ->> 'total')::numeric, 0),
        (p ->> 'fee')::numeric, (p ->> 'earnings')::numeric, NULLIF(p ->> 'payout_currency', '')::char(3),
        (p ->> 'payout_earnings')::numeric, v_sandbox, (p ->> 'created_at')::timestamptz, now()
    )
    ON CONFLICT (adjustment_id) DO UPDATE SET
        invoice_id = COALESCE(EXCLUDED.invoice_id, paddle_adjustments.invoice_id),
        action = EXCLUDED.action, type = COALESCE(EXCLUDED.type, paddle_adjustments.type),
        status = EXCLUDED.status, reason = COALESCE(EXCLUDED.reason, paddle_adjustments.reason),
        currency = EXCLUDED.currency, subtotal = EXCLUDED.subtotal, tax = EXCLUDED.tax, total = EXCLUDED.total,
        fee = COALESCE(EXCLUDED.fee, paddle_adjustments.fee),
        earnings = COALESCE(EXCLUDED.earnings, paddle_adjustments.earnings),
        payout_currency = COALESCE(EXCLUDED.payout_currency, paddle_adjustments.payout_currency),
        payout_earnings = COALESCE(EXCLUDED.payout_earnings, paddle_adjustments.payout_earnings),
        is_sandbox = EXCLUDED.is_sandbox, synced_at = now();

    -- Onaylanmış iade/chargeback faturanın tamamını karşılıyorsa fatura kapanır (kısmi iade faturayı PAID bırakır,
    -- gelir fonksiyonu tutarı düşer). Mantık admin_refund_invoice ile aynıdır.
    IF v_invoice IS NOT NULL AND v_status = 'approved' AND v_action IN ('refund', 'chargeback') AND NOT v_sandbox THEN
        SELECT i.total INTO v_inv_total FROM invoices i WHERE i.id = v_invoice AND i.status = 'PAID';
        IF v_inv_total IS NOT NULL THEN
            SELECT COALESCE(sum(a.total), 0) INTO v_refunded
            FROM paddle_adjustments a
            WHERE a.invoice_id = v_invoice AND a.status = 'approved' AND a.action IN ('refund', 'chargeback') AND NOT a.is_sandbox;
            IF v_refunded >= v_inv_total THEN
                UPDATE invoices SET status = 'REFUNDED', updated_at = now() WHERE id = v_invoice AND status = 'PAID';
                UPDATE payments SET status = 'REFUNDED' WHERE invoice_id = v_invoice AND status = 'SUCCEEDED';
                RETURN 'refunded';
            END IF;
        END IF;
    END IF;

    RETURN 'recorded';
END;
$$;
REVOKE ALL ON FUNCTION paddle_upsert_adjustment(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION paddle_upsert_adjustment(jsonb) TO hosting_app;

-- Aylık gelir: 223'teki hesap + onaylı kısmi iadeler (hâlâ PAID faturalarda) tutardan, KDV'den ve net kazançtan düşer.
-- Tamamen iade edilen fatura REFUNDED olduğu için zaten dışarıda kalır.
DROP FUNCTION IF EXISTS admin_revenue_months_net(integer);
CREATE FUNCTION admin_revenue_months_net(p_months integer DEFAULT 12)
RETURNS TABLE(
    month timestamptz, currency text, paid_total numeric, invoice_count bigint, tax_total numeric,
    fee_estimate numeric, fee_actual_count bigint, payout_currency text, payout_earnings numeric, refund_total numeric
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
         CASE WHEN count(t.payout_earnings) = count(*) THEN COALESCE(sum(t.payout_earnings), 0) END,
         COALESCE(sum(t.refunded), 0)
  FROM (
    SELECT date_trunc('month', i.paid_at) AS month, i.currency::text AS currency,
           i.total - COALESCE(pa.refunded, 0) AS total,
           COALESCE(pt.tax, i.tax_amount) - COALESCE(pa.refunded_tax, 0) AS tax,
           pt.fee, pt.payout_currency::text AS payout_currency,
           CASE WHEN pa.invoice_id IS NULL THEN pt.payout_earnings
                WHEN pa.adjustment_count = pa.payout_count THEN pt.payout_earnings - pa.refunded_payout
           END AS payout_earnings,
           COALESCE(pa.refunded, 0) AS refunded
    FROM invoices i
    LEFT JOIN paddle_transactions pt
           ON pt.invoice_id = i.id AND pt.status = 'completed' AND NOT pt.is_sandbox
    LEFT JOIN (
      SELECT a.invoice_id, sum(a.total) AS refunded, sum(a.tax) AS refunded_tax,
             sum(a.payout_earnings) AS refunded_payout, count(*) AS adjustment_count, count(a.payout_earnings) AS payout_count
      FROM paddle_adjustments a
      WHERE a.status = 'approved' AND a.action IN ('refund', 'chargeback') AND NOT a.is_sandbox AND a.invoice_id IS NOT NULL
      GROUP BY a.invoice_id
    ) pa ON pa.invoice_id = i.id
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

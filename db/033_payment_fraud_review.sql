-- Iyzico `fraudStatus=0` işlemleri tahsil edilmiş/başarısız sayılmaz;
-- sağlayıcının fraud incelemesi sonuçlanana kadar hizmet açılmamalıdır.

ALTER TABLE payment_attempts
    DROP CONSTRAINT IF EXISTS payment_attempts_status_check;
ALTER TABLE payment_attempts
    ADD CONSTRAINT payment_attempts_status_check
    CHECK (status IN ('INITIALIZING', 'PENDING', 'REVIEW', 'SUCCEEDED', 'FAILED'));

DROP INDEX IF EXISTS payment_attempts_one_active_per_invoice;
CREATE UNIQUE INDEX payment_attempts_one_active_per_invoice
    ON payment_attempts (invoice_id)
    WHERE status IN ('INITIALIZING', 'PENDING', 'REVIEW');

CREATE OR REPLACE FUNCTION payment_attempt_reserve(
    p_invoice_id uuid,
    p_user_id uuid,
    p_conversation_id text
)
RETURNS payment_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    inv RECORD;
    result payment_attempts;
BEGIN
    SELECT * INTO inv
    FROM invoices
    WHERE id = p_invoice_id AND user_id = p_user_id
    FOR UPDATE;

    IF inv.id IS NULL THEN RAISE EXCEPTION 'PAYMENT_INVOICE_NOT_FOUND'; END IF;
    IF inv.status <> 'UNPAID' THEN RAISE EXCEPTION 'PAYMENT_INVOICE_NOT_PAYABLE'; END IF;

    UPDATE payment_attempts
    SET status = 'FAILED',
        error_message = 'Checkout Form başlatma rezervasyonu zaman aşımına uğradı.',
        completed_at = NOW(),
        updated_at = NOW()
    WHERE invoice_id = p_invoice_id
      AND status = 'INITIALIZING'
      AND created_at < NOW() - INTERVAL '30 minutes';

    SELECT * INTO result
    FROM payment_attempts
    WHERE invoice_id = p_invoice_id
      AND status IN ('PENDING', 'REVIEW')
    LIMIT 1;
    IF result.id IS NOT NULL THEN RETURN result; END IF;

    IF EXISTS (
        SELECT 1 FROM payment_attempts
        WHERE invoice_id = p_invoice_id AND status = 'INITIALIZING'
    ) THEN
        RAISE EXCEPTION 'PAYMENT_ATTEMPT_ACTIVE';
    END IF;

    INSERT INTO payment_attempts (
        user_id, invoice_id, conversation_id, token_hash, amount, currency, status
    ) VALUES (
        p_user_id, p_invoice_id, p_conversation_id, NULL, inv.total, inv.currency, 'INITIALIZING'
    ) RETURNING * INTO result;
    RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION payment_attempt_complete(
    p_conversation_id text,
    p_token_hash text,
    p_status text,
    p_iyzico_payment_id text DEFAULT NULL,
    p_iyzico_transaction_id text DEFAULT NULL,
    p_error_message text DEFAULT NULL
)
RETURNS payment_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    att RECORD;
    already_paid boolean;
BEGIN
    IF p_status NOT IN ('REVIEW', 'SUCCEEDED', 'FAILED') THEN
        RAISE EXCEPTION 'geçersiz durum: %', p_status;
    END IF;

    SELECT * INTO att FROM payment_attempts WHERE conversation_id = p_conversation_id FOR UPDATE;
    IF att.id IS NULL THEN RAISE EXCEPTION 'ödeme denemesi bulunamadı: %', p_conversation_id; END IF;
    IF att.token_hash <> p_token_hash THEN RAISE EXCEPTION 'ödeme jetonu eşleşmedi: %', p_conversation_id; END IF;

    IF att.status IN ('SUCCEEDED', 'FAILED') THEN RETURN att; END IF;
    IF att.status NOT IN ('PENDING', 'REVIEW') THEN
        RAISE EXCEPTION 'ödeme denemesi tamamlanabilir durumda değil: %', att.status;
    END IF;

    UPDATE payment_attempts SET
        status = p_status,
        iyzico_payment_id = COALESCE(p_iyzico_payment_id, iyzico_payment_id),
        iyzico_transaction_id = COALESCE(p_iyzico_transaction_id, iyzico_transaction_id),
        error_message = p_error_message,
        completed_at = CASE WHEN p_status = 'REVIEW' THEN NULL ELSE NOW() END,
        updated_at = NOW()
    WHERE id = att.id
    RETURNING * INTO att;

    IF p_status = 'SUCCEEDED' THEN
        SELECT invoice_mark_paid(att.invoice_id, 'IYZICO', 'iyzico', p_iyzico_payment_id) INTO already_paid;
        IF NOT already_paid THEN
            UPDATE payment_attempts
            SET error_message = 'Fatura bu ödemeden önce başka bir denemeyle zaten ödenmiş olabilir — olası mükerrer tahsilat, elle incele.'
            WHERE id = att.id
            RETURNING * INTO att;
        END IF;
    END IF;

    RETURN att;
END;
$$;

REVOKE ALL ON FUNCTION payment_attempt_reserve(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION payment_attempt_complete(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_attempt_reserve(uuid, uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION payment_attempt_complete(text, text, text, text, text, text) TO hosting_app;

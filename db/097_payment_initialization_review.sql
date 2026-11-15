-- A timeout after Iyzico accepts initialize is ambiguous: automatically
-- releasing the invoice lock can let a second checkout collect twice.
CREATE OR REPLACE FUNCTION payment_attempt_review_initialization(p_conversation_id text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE payment_attempts
    SET status = 'REVIEW',
        error_message = 'Ödeme sağlayıcısı yanıtı belirsiz; yeni denemeden önce mutabakat gerekir.',
        updated_at = NOW()
    WHERE conversation_id = p_conversation_id
      AND status = 'INITIALIZING';
$$;

REVOKE ALL ON FUNCTION payment_attempt_review_initialization(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_attempt_review_initialization(text) TO hosting_app;

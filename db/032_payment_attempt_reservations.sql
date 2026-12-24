-- Bir faturaya aynı anda yalnızca bir Iyzico Checkout Form açılabilir.
--
-- Önceki akış sağlayıcı oturumunu açtıktan sonra payment_attempts satırını
-- yazıyordu. İki eşzamanlı istek bu aralıkta iki ayrı, ödenebilir form
-- üretebilirdi. Artık sağlayıcıya gitmeden önce veritabanında atomik yer
-- ayrılıyor; yalnız rezervasyonu alan istek Checkout Form oluşturabiliyor.

ALTER TABLE payment_attempts
    ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE payment_attempts
    ADD COLUMN IF NOT EXISTS checkout_url_ciphertext TEXT;

ALTER TABLE payment_attempts
    DROP CONSTRAINT IF EXISTS payment_attempts_status_check;
ALTER TABLE payment_attempts
    ADD CONSTRAINT payment_attempts_status_check
    CHECK (status IN ('INITIALIZING', 'PENDING', 'SUCCEEDED', 'FAILED'));

-- Bu indeks eklenemiyorsa üretimde daha önceden oluşmuş birden fazla açık
-- deneme vardır ve migration bilinçli olarak durur; finansal kayıtları sessizce
-- geçersizleştirmek yerine önce bu satırlar elle incelenmelidir.
CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_one_active_per_invoice
    ON payment_attempts (invoice_id)
    WHERE status IN ('INITIALIZING', 'PENDING');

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
    -- Fatura kilidi, iki farklı process'in aynı faturayı aynı anda rezerve
    -- etmesini engeller. 30 dakikadan eski yarım rezervasyonlar tekrar denemeyi
    -- sonsuza kadar bloke etmesin diye başarısız sayılır.
    SELECT * INTO inv
    FROM invoices
    WHERE id = p_invoice_id AND user_id = p_user_id
    FOR UPDATE;

    IF inv.id IS NULL THEN
        RAISE EXCEPTION 'PAYMENT_INVOICE_NOT_FOUND';
    END IF;
    IF inv.status <> 'UNPAID' THEN
        RAISE EXCEPTION 'PAYMENT_INVOICE_NOT_PAYABLE';
    END IF;

    UPDATE payment_attempts
    SET status = 'FAILED',
        error_message = 'Checkout Form başlatma rezervasyonu zaman aşımına uğradı.',
        completed_at = NOW(),
        updated_at = NOW()
    WHERE invoice_id = p_invoice_id
      AND status = 'INITIALIZING'
      AND created_at < NOW() - INTERVAL '30 minutes';

    -- Form daha önce başarıyla açıldıysa ikinci form üretme; uygulama şifreli
    -- URL'yi çözüp aynı Iyzico sayfasına yeniden yönlendirebilir.
    SELECT * INTO result
    FROM payment_attempts
    WHERE invoice_id = p_invoice_id
      AND status = 'PENDING'
    LIMIT 1;
    IF result.id IS NOT NULL THEN
        RETURN result;
    END IF;

    IF EXISTS (
        SELECT 1 FROM payment_attempts
        WHERE invoice_id = p_invoice_id
          AND status = 'INITIALIZING'
    ) THEN
        RAISE EXCEPTION 'PAYMENT_ATTEMPT_ACTIVE';
    END IF;

    INSERT INTO payment_attempts (
        user_id, invoice_id, conversation_id, token_hash, amount, currency, status
    ) VALUES (
        p_user_id, p_invoice_id, p_conversation_id, NULL, inv.total, inv.currency, 'INITIALIZING'
    )
    RETURNING * INTO result;

    RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION payment_attempt_activate(
    p_conversation_id text,
    p_token_hash text,
    p_checkout_url_ciphertext text
)
RETURNS payment_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result payment_attempts;
BEGIN
    IF p_token_hash IS NULL OR p_token_hash = '' OR
       p_checkout_url_ciphertext IS NULL OR p_checkout_url_ciphertext = '' THEN
        RAISE EXCEPTION 'PAYMENT_SESSION_DATA_REQUIRED';
    END IF;

    UPDATE payment_attempts
    SET token_hash = p_token_hash,
        checkout_url_ciphertext = p_checkout_url_ciphertext,
        status = 'PENDING',
        updated_at = NOW()
    WHERE conversation_id = p_conversation_id
      AND status = 'INITIALIZING'
    RETURNING * INTO result;

    IF result.id IS NULL THEN
        RAISE EXCEPTION 'PAYMENT_RESERVATION_NOT_FOUND';
    END IF;
    RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION payment_attempt_fail_initialization(
    p_conversation_id text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE payment_attempts
    SET status = 'FAILED',
        error_message = 'Ödeme sağlayıcısı oturumu başlatılamadı.',
        completed_at = NOW(),
        updated_at = NOW()
    WHERE conversation_id = p_conversation_id
      AND status = 'INITIALIZING';
$$;

REVOKE ALL ON FUNCTION payment_attempt_reserve(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION payment_attempt_activate(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION payment_attempt_fail_initialization(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION payment_attempt_reserve(uuid, uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION payment_attempt_activate(text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION payment_attempt_fail_initialization(text) TO hosting_app;

-- 042 — Terk edilmiş PENDING/REVIEW ödeme denemeleri faturayı sonsuza
-- kadar kilitlemesin.
--
-- payment_attempt_reserve şimdiye kadar yalnız INITIALIZING satırları
-- (30 dk) zaman aşımına uğratıyordu. Müşteri Checkout Form'u açıp hiç
-- tamamlamazsa (PENDING) ya da webhook/callback kaybolursa (REVIEW) satır
-- sonsuza dek o durumda kalıyor; sonraki her deneme aynı (artık geçersiz)
-- checkout_url_ciphertext'i döndürüyor ve payment_attempts_one_active_per_invoice
-- indeksi yeni bir deneme açılmasını engelliyor — fatura kalıcı ödenemez hâle
-- geliyor.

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

    -- Checkout Form açıldı ama hiç tamamlanmadı: Iyzico'nun kendi form
    -- oturumu da benzer bir süre sonra geçersizleşir; müşteri sekmeyi kapatıp
    -- gittiyse burada süresiz beklemenin anlamı yok, yeniden denemesine izin
    -- veriyoruz.
    UPDATE payment_attempts
    SET status = 'FAILED',
        error_message = 'Checkout Form tamamlanmadan zaman aşımına uğradı.',
        completed_at = NOW(),
        updated_at = NOW()
    WHERE invoice_id = p_invoice_id
      AND status = 'PENDING'
      AND created_at < NOW() - INTERVAL '30 minutes';

    -- Sağlayıcı fraud incelemesi saatler/günler sürebilir; erken düşürmek
    -- gerçek bir incelemeyi yarıda keserdi. Ama kayıp bir webhook/callback
    -- yüzünden fatura süresiz kilitli kalmasın diye 48 saat sonra elle
    -- inceleme gerektiren FAILED'e düşürüp müşterinin yeniden deneyebilmesini
    -- sağlıyoruz — sağlayıcı daha sonra SUCCESS bildirirse bu zaten OPS_RUNBOOK'ta
    -- tarif edilen elle mutabakat sürecine girer.
    UPDATE payment_attempts
    SET status = 'FAILED',
        error_message = 'Sağlayıcı incelemesi zaman aşımına uğradı; gerekirse elle inceleyin.',
        completed_at = NOW(),
        updated_at = NOW()
    WHERE invoice_id = p_invoice_id
      AND status = 'REVIEW'
      AND created_at < NOW() - INTERVAL '48 hours';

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

REVOKE ALL ON FUNCTION payment_attempt_reserve(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_attempt_reserve(uuid, uuid, text) TO hosting_app;

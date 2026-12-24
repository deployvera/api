-- Iyzico Checkout Form ödeme denemeleri.
--
-- `payments` tablosu yalnızca BAŞARILI ödemeyi kaydediyor; ama bir Checkout
-- Form akışında "başlatıldı ama sonuçlanmadı" ve "reddedildi" durumları da
-- var, bunları izleyecek bir yer lazım. Ayrıca callback (kimlik doğrulamasız,
-- tarayıcıdan) ve webhook (kimlik doğrulamasız, sunucudan) aynı ödemeyi iki
-- kez bildirebilir — tamamlama tek bir SECURITY DEFINER fonksiyonda, satır
-- kilidiyle atomik ve idempotent olmalı.

CREATE TABLE IF NOT EXISTS payment_attempts (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    invoice_id            UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    provider              TEXT NOT NULL DEFAULT 'iyzico',
    -- Iyzico'ya giden her istekte kullanılan korelasyon kimliği; aynı
    -- zamanda callback/webhook'tan gelen sonucu hangi denemeye ait olduğunu
    -- bulmak için tek anahtarımız (ikisi de bize invoice id taşımıyor).
    conversation_id       TEXT NOT NULL,
    -- Ham token asla saklanmıyor — yalnızca SHA-256'sı. Callback/webhook
    -- kendi tokenını getirdiğinde bu denemeyle eşleştiğini doğrulamak için
    -- yeterli, token'ı veritabanında tutmaya gerek yok.
    token_hash            TEXT NOT NULL,
    -- Fatura toplamından KOPYALANIYOR (istemciden değil): Iyzico'ya
    -- gönderilen ve yanıt imzasıyla doğrulanan tutar hep buradan gelir.
    amount                NUMERIC(12, 2) NOT NULL,
    currency              CHAR(3) NOT NULL DEFAULT 'TRY',
    status                TEXT NOT NULL DEFAULT 'PENDING',
    -- Iyzico'nun ödeme kimliği (bilgi amaçlı / destek yazışması için).
    iyzico_payment_id     TEXT,
    -- İade çağrısının istediği asıl kimlik budur (paymentId değil).
    iyzico_transaction_id TEXT,
    error_message         TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at          TIMESTAMPTZ,
    CONSTRAINT payment_attempts_status_check CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED'))
);

-- Aynı conversation_id ile iki kayıt oluşmasın (üretimde crypto.randomUUID()
-- ile çakışma pratikte imkansız, ama son savunma hattı ucuz).
CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_conversation_unique
    ON payment_attempts (conversation_id);
CREATE INDEX IF NOT EXISTS payment_attempts_invoice_idx ON payment_attempts (invoice_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_attempts_user_idx    ON payment_attempts (user_id, created_at DESC);

GRANT SELECT ON payment_attempts TO hosting_app;

ALTER TABLE payment_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_attempts_self ON payment_attempts;
CREATE POLICY payment_attempts_self ON payment_attempts
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

-- Yazma işlemleri yalnızca aşağıdaki fonksiyonlardan; callback/webhook
-- uçlarının kullanıcı bağlamı (app.user_id) yok, bu yüzden hepsi RLS'i
-- BİLEREK aşan SECURITY DEFINER — dar, tek işlik fonksiyonlar.

/**
 * Iyzico'ya initialize isteği BAŞARILI olduktan sonra çağrılır (token elde
 * edildikten sonra — sırası önemli, bkz. lib/invoices.js).
 *
 * Tutar ve para birimi parametre olarak alınmıyor: faturadan okunuyor ki
 * hiçbir çağıran yanlışlıkla (ya da art niyetle) farklı bir tutar yazamasın.
 */
CREATE OR REPLACE FUNCTION payment_attempt_create(
    p_invoice_id uuid,
    p_user_id uuid,
    p_conversation_id text,
    p_token_hash text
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
    SELECT * INTO inv FROM invoices WHERE id = p_invoice_id AND user_id = p_user_id;
    IF inv.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı: %', p_invoice_id;
    END IF;
    IF inv.status <> 'UNPAID' THEN
        RAISE EXCEPTION 'fatura ödenebilir durumda değil: %', p_invoice_id;
    END IF;

    INSERT INTO payment_attempts (user_id, invoice_id, conversation_id, token_hash, amount, currency)
    VALUES (p_user_id, p_invoice_id, p_conversation_id, p_token_hash, inv.total, inv.currency)
    RETURNING * INTO result;

    RETURN result;
END;
$$;

/** Callback/webhook'un getirdiği token'ı doğrulamadan önce denemeyi bulur. */
CREATE OR REPLACE FUNCTION payment_attempt_get_by_conversation(p_conversation_id text)
RETURNS SETOF payment_attempts
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT * FROM payment_attempts WHERE conversation_id = p_conversation_id;
$$;

/**
 * Denemeyi SONUÇLANDIRIR — tek atomik nokta.
 *
 * Callback ve webhook aynı sonucu iki kez getirebilir (webhook 2xx alana
 * kadar 15 dakikada bir 3 kez tekrar dener); satır kilitlenip durum zaten
 * PENDING değilse hiçbir şey yapmadan mevcut satır aynen döner — ikinci
 * çağrı sessizce idempotent.
 *
 * token_hash uyuşmazlığı bir hata: conversation_id tahmin edilebilir bir
 * şey olmasa da, ekstra doğrulama katmanı ucuz.
 */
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
    IF p_status NOT IN ('SUCCEEDED', 'FAILED') THEN
        RAISE EXCEPTION 'geçersiz durum: %', p_status;
    END IF;

    SELECT * INTO att FROM payment_attempts WHERE conversation_id = p_conversation_id FOR UPDATE;
    IF att.id IS NULL THEN
        RAISE EXCEPTION 'ödeme denemesi bulunamadı: %', p_conversation_id;
    END IF;
    IF att.token_hash <> p_token_hash THEN
        RAISE EXCEPTION 'ödeme jetonu eşleşmedi: %', p_conversation_id;
    END IF;

    IF att.status <> 'PENDING' THEN
        RETURN att;
    END IF;

    UPDATE payment_attempts SET
        status = p_status,
        iyzico_payment_id = COALESCE(p_iyzico_payment_id, iyzico_payment_id),
        iyzico_transaction_id = COALESCE(p_iyzico_transaction_id, iyzico_transaction_id),
        error_message = p_error_message,
        completed_at = NOW(),
        updated_at = NOW()
    WHERE id = att.id
    RETURNING * INTO att;

    IF p_status = 'SUCCEEDED' THEN
        SELECT invoice_mark_paid(att.invoice_id, 'IYZICO', 'iyzico', p_iyzico_payment_id) INTO already_paid;

        -- invoice_mark_paid false dönerse fatura BAŞKA bir denemeyle (ör.
        -- iki sekmede aynı anda ödeme) zaten kapanmış demektir — parayı
        -- Iyzico gerçekten tahsil etti ama bizim tarafta ikinci bir ödeme
        -- kaydı açılmadı. Sessizce yutmuyoruz: elle incelensin diye
        -- işaretliyoruz, iade akışı en son (en yeni) SUCCEEDED denemeyi
        -- seçtiği için de bu muhtemel mükerrer tahsilat öne çıkar.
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

/** İade akışı için: bir faturanın (varsa) başarıyla tamamlanmış son denemesi. */
CREATE OR REPLACE FUNCTION payment_attempt_for_invoice(p_invoice_id uuid)
RETURNS SETOF payment_attempts
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    -- created_at ikinci sıralama ölçütü: iki tamamlanma aynı mikrosaniyeye
    -- denk gelirse (pratikte neredeyse imkansız) yine de belirlenimli kalsın.
    SELECT * FROM payment_attempts
    WHERE invoice_id = p_invoice_id AND status = 'SUCCEEDED'
    ORDER BY completed_at DESC, created_at DESC
    LIMIT 1;
$$;

/**
 * Admin iade akışı önce faturanın hâlâ PAID olduğunu görmeli — aksi halde
 * zaten iade edilmiş bir faturaya ikinci kez sağlayıcı iade çağrısı
 * gönderebilir (bkz. lib/admin.js refundInvoice).
 */
CREATE OR REPLACE FUNCTION admin_get_invoice(p_invoice_id uuid)
RETURNS SETOF invoices
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT * FROM invoices WHERE id = p_invoice_id;
$$;

REVOKE ALL ON FUNCTION payment_attempt_create(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION payment_attempt_get_by_conversation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION payment_attempt_complete(text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION payment_attempt_for_invoice(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_invoice(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION payment_attempt_create(uuid, uuid, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION payment_attempt_get_by_conversation(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION payment_attempt_complete(text, text, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION payment_attempt_for_invoice(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_invoice(uuid) TO hosting_app;

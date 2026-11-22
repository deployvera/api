-- 170 — Giden e-posta kayıt defteri (email_outbox).
-- Her gönderim denemesinin SONUCU burada izlenir: tür, durum, deneme sayısı, hata kodu.
-- Alıcı adresi, konu, gövde, OTP, bağlantı veya SMTP tanılama metni SAKLANMAZ; yalnız
-- normalize edilmiş adresin SHA-256 özeti (email_suppressions ile aynı) ve alan adı tutulur.
-- Tablo yalnız sunucu bağlamındadır; HTTP ucu yönetici kimliği doğrulandıktan sonra okur.
-- Geri alma: DROP TABLE email_outbox; DROP FUNCTION release_first_deploy_review_mail(uuid);
--            DROP FUNCTION release_referral_invite_prompt(uuid);
BEGIN;

CREATE TABLE IF NOT EXISTS email_outbox (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind                TEXT NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{1,63}$'),
    user_id             UUID REFERENCES users(id) ON DELETE SET NULL,
    recipient_hash      TEXT NOT NULL CHECK (recipient_hash ~ '^[a-f0-9]{64}$'),
    recipient_domain    TEXT NOT NULL CHECK (length(recipient_domain) BETWEEN 1 AND 253),
    status              TEXT NOT NULL CHECK (status IN ('QUEUED', 'SENT', 'FAILED', 'SKIPPED_SUPPRESSED')),
    attempts            INTEGER NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 0 AND 100),
    error_code          TEXT CHECK (error_code ~ '^[A-Z0-9_]{2,64}$'),
    provider_message_id TEXT CHECK (length(provider_message_id) <= 256),
    -- Yeniden denemede içerik üretmek için gereken, kişisel olmayan başvurular
    -- (ör. {"invoiceId": "<uuid>"}). Adres, ad, metin veya sır YAZILMAZ.
    context             JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(context) = 'object' AND pg_column_size(context) <= 512),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    next_retry_at       TIMESTAMPTZ,
    sent_at             TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS email_outbox_created_idx ON email_outbox (created_at DESC);
CREATE INDEX IF NOT EXISTS email_outbox_kind_status_idx ON email_outbox (kind, status, created_at DESC);
CREATE INDEX IF NOT EXISTS email_outbox_retry_idx ON email_outbox (next_retry_at) WHERE status = 'FAILED';
CREATE INDEX IF NOT EXISTS email_outbox_user_kind_idx ON email_outbox (user_id, kind) WHERE user_id IS NOT NULL;

-- Least-privilege: silme yetkisi yok (kayıt defteri yalnız eklenir/güncellenir); PUBLIC erişimi yok.
REVOKE ALL ON email_outbox FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON email_outbox TO hosting_app;

-- İlk deploy incelemesi / davet e-postası: sent_at artık talep anında kalıcı değildir.
-- Gönderim BAŞARISIZ olursa uygulama bu işlevle işareti geri alır ve sonraki turda tekrar denenir.
-- Üst sınır: aynı kullanıcı ve tür için 3 başarısız kayıt (email_outbox) sonrası işaret kalır.
CREATE OR REPLACE FUNCTION release_first_deploy_review_mail(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'SERVER_ONLY';
    END IF;
    IF (SELECT count(*) FROM email_outbox
         WHERE user_id = p_user_id AND kind = 'first_deploy_review' AND status = 'FAILED') >= 3 THEN
        RETURN FALSE;
    END IF;
    UPDATE users SET first_deploy_review_mail_sent_at = NULL
     WHERE id = p_user_id AND first_deploy_review_mail_sent_at IS NOT NULL;
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION release_referral_invite_prompt(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'SERVER_ONLY';
    END IF;
    IF (SELECT count(*) FROM email_outbox
         WHERE user_id = p_user_id AND kind = 'referral_invite_prompt' AND status = 'FAILED') >= 3 THEN
        RETURN FALSE;
    END IF;
    UPDATE users SET referral_invite_mail_sent_at = NULL
     WHERE id = p_user_id AND referral_invite_mail_sent_at IS NOT NULL;
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION release_first_deploy_review_mail(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_first_deploy_review_mail(uuid) TO hosting_app;
REVOKE ALL ON FUNCTION release_referral_invite_prompt(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_referral_invite_prompt(uuid) TO hosting_app;

COMMIT;

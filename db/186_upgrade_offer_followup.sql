-- 186 — send_upgrade_offer "followup" aşaması.
-- upgrade_offer_sends'e: ilk postanın Message-ID'si ve konusu (yanıt zinciri için), ek postanın gönderim kaydı.
--   message_id          ilk postanın Message-ID başlığı (açılı parantezli); yoksa NULL (zincirleme yapılmaz)
--   subject             ilk postanın gönderilen konusu; yoksa ek posta konusu yeniden hesaplanır
--   followup_sent_at    ek postanın ayrıldığı an (koşullu UPDATE ile, gönderimden ÖNCE); NULL = gönderilmedi
--   followup_approval_id ek postayı ayıran onay
-- Mevcut satırlar için message_id, email_outbox'taki (tür 'upgrade_offer', durum SENT) kayıttan doldurulur
-- (email_outbox.user_id ile eşleşir; provider_message_id nodemailer'ın Message-ID'sidir). Eşleşmeyen satır NULL kalır.
-- Geri almak: ALTER TABLE upgrade_offer_sends DROP COLUMN message_id, DROP COLUMN subject,
--            DROP COLUMN followup_sent_at, DROP COLUMN followup_approval_id;
-- email_outbox.kind üzerinde sabit liste yok (yalnız ad deseni), 'upgrade_offer_followup' ek değişiklik gerektirmez.

ALTER TABLE upgrade_offer_sends
    ADD COLUMN IF NOT EXISTS message_id text CHECK (message_id IS NULL OR char_length(message_id) <= 300),
    ADD COLUMN IF NOT EXISTS subject text CHECK (subject IS NULL OR char_length(subject) <= 300),
    ADD COLUMN IF NOT EXISTS followup_sent_at timestamptz,
    ADD COLUMN IF NOT EXISTS followup_approval_id text;

UPDATE upgrade_offer_sends s
   SET message_id = o.provider_message_id
  FROM (SELECT DISTINCT ON (user_id) user_id, provider_message_id
          FROM email_outbox
         WHERE kind = 'upgrade_offer' AND status = 'SENT' AND provider_message_id IS NOT NULL AND user_id IS NOT NULL
         ORDER BY user_id, sent_at DESC NULLS LAST, created_at DESC) o
 WHERE s.user_id = o.user_id AND s.message_id IS NULL;

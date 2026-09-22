-- SECURITY MIGRATION
--
-- Eski production ayarı refresh çerezini `.deployvera.com` kapsamına
-- yazıyordu. Müşteri uygulamaları `*.apps.deployvera.com` üzerinde çalıştığı
-- için bu jetonlar güvenli kabul edilemez. Host-only çereze geçiş sırasında
-- tüm mevcut refresh oturumlarını bir kez iptal et; kullanıcı yeniden giriş
-- yaptığında yalnız API hostuna bağlı temiz bir oturum oluşur.
UPDATE refresh_tokens
SET revoked_at = NOW(),
    revoked_reason = 'SECURITY_COOKIE_SCOPE'
WHERE revoked_at IS NULL;

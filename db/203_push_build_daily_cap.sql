-- 203 — Deneme/ücretsiz hesaplar için günlük push derleme tavanı (lib/push-build-cap.js).
-- 1) deployment_events.action CHECK'ine 'PUSH_RATE_LIMITED' eklenir: tavan aşılınca derleme başlatılmaz,
--    müşterinin geçmişinde nedenini gösteren bir olay yazılır. Bu satırlar action='DEPLOY' olmadığı için sayıma girmez.
--    Kısıt otomatik adıyla (deployment_events_action_check) düşürülüp yeniden kurulur; yalnız izin verilen küme genişler,
--    mevcut satırların hiçbiri geçersiz olmaz. ADD CONSTRAINT tablo taramasıyla doğrular (olay tablosu küçük; kısa kilit).
-- 2) Sayım için kısmi indeks: (user_id, created_at DESC) WHERE action = 'DEPLOY'. Mevcut indeks deployment_id ikinci
--    sütunda olduğundan kullanıcı+zaman aralığı taraması için yetmez. CONCURRENTLY kullanılmaz (migration tek psql
--    oturumunda çalışır; bkz. 146).
-- Geri alma: DROP INDEX IF EXISTS deployment_events_push_cap_idx; PUSH_RATE_LIMITED satırlarını silip kısıtı eski listeye döndür.
BEGIN;
ALTER TABLE deployment_events DROP CONSTRAINT IF EXISTS deployment_events_action_check;
ALTER TABLE deployment_events ADD CONSTRAINT deployment_events_action_check
    CHECK (action IN ('IMPORT', 'DEPLOY', 'START', 'STOP', 'RESTART', 'PUSH_RATE_LIMITED'));
COMMIT;

CREATE INDEX IF NOT EXISTS deployment_events_push_cap_idx
    ON deployment_events (user_id, created_at DESC)
    WHERE action = 'DEPLOY';

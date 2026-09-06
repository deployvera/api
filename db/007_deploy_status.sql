-- 007 — "Başlatılıyor" durumu.
--
-- Duran bir konteyneri başlatmak derleme değil; ikisini aynı durumla
-- göstermek panelde "Derleniyor..." yazdırıyordu. Kısa ömürlü ama ayrı
-- bir durum gerekiyor.

ALTER TABLE deployments DROP CONSTRAINT IF EXISTS deployments_status_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_status_check CHECK (status IN (
    'QUEUED', 'BUILDING', 'STARTING', 'LIVE', 'FAILED', 'STOPPED'
));

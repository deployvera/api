-- 045 — 14 günlük deneme yalnızca Konteyner Başlangıç'ta.
--
-- 030 başlangıçta tüm konteyner planlarına deneme süresi tanımlamıştı.
-- Uygulanmış migration dosyası değiştirilemeyeceği için bu ürün kuralı ayrı,
-- ileriye dönük migration ile düzeltilir. NULL değer katalogdaki deneme
-- düğmesini gizler; API ayrıca plan kimliğini doğrudan denetler.
UPDATE plans
SET trial_days = CASE WHEN id = 'container-basic' THEN 14 ELSE NULL END
WHERE kind = 'CONTAINER';

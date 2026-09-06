-- 006 — Coolify eşlemesi.
--
-- Coolify projesi hizmet başına açılıyor: bir abonelik altındaki bütün
-- uygulamalar aynı projede toplanıyor, hizmet kapandığında proje toptan
-- silinebiliyor. Bu yüzden proje kimliği dağıtımda değil hizmette duruyor.

ALTER TABLE services ADD COLUMN IF NOT EXISTS coolify_project_uuid TEXT;

-- Konteynerin dinlediği port; ters vekil trafiği buraya yönlendiriyor.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS port INTEGER NOT NULL DEFAULT 3000;

-- Son derleme hakkında panelde gösterilecek özet.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS last_error TEXT;

-- 005'te dağıtım satırındaydı; hizmete taşındı (yukarıya bak).
ALTER TABLE deployments DROP COLUMN IF EXISTS coolify_project_uuid;

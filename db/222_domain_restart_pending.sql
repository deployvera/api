-- 222 — Derleme sürerken bağlanan/kaldırılan alan adı, dağıtım canlıya çıkınca bir kez yeniden başlatılır.
-- Neden: setCustomDomain/removeCustomDomain yalnız LIVE dağıtımı yeniden başlatıyordu. QUEUED/BUILDING/STARTING
-- sırasında yapılan değişiklikte derleme eski adresle başlamış olabilir; yeni alan adı bir sonraki dağıtıma kadar yanıt vermezdi.
-- Bayrak, alan adı değiştiğinde (durum geçişliyse) kalkar; LIVE olunca bir yeniden başlatma yapılıp temizlenir.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS domain_restart_pending boolean NOT NULL DEFAULT false;

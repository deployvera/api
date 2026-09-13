-- 035 — Eski/demo konteyner hizmetleri için plan anındaki limitleri tamamla.
-- Yeni siparişlerde bu değerler zaten sipariş sırasında kopyalanır; bu adım
-- yalnız önceki kayıtların arayüzde boş "vCPU / MB" görünmesini önler.

UPDATE services s
SET
    cpu_limit = COALESCE(s.cpu_limit, p.cpu_limit),
    memory_mb = COALESCE(s.memory_mb, p.memory_mb),
    disk_gb = COALESCE(s.disk_gb, p.disk_gb),
    app_quota = CASE WHEN s.app_quota IS NULL OR s.app_quota < 1 THEN p.app_quota ELSE s.app_quota END,
    updated_at = NOW()
FROM plans p
WHERE s.plan_id = p.id
  AND p.kind = 'CONTAINER'
  AND (s.cpu_limit IS NULL OR s.memory_mb IS NULL OR s.disk_gb IS NULL OR s.app_quota IS NULL OR s.app_quota < 1);

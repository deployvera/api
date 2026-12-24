-- 040 — 039'dan önce adminin kendi hesabından aldığı ücretsiz konteyner
-- hizmetlerinde NULL bırakılan kaynakları paket limitleriyle tamamla.
-- app_quota yöneticiye özel yüksek değer olarak korunur.

UPDATE services s
SET
    cpu_limit = COALESCE(s.cpu_limit, p.cpu_limit),
    memory_mb = COALESCE(s.memory_mb, p.memory_mb),
    disk_gb = COALESCE(s.disk_gb, p.disk_gb),
    updated_at = NOW()
FROM plans p
JOIN users u ON lower(u.role) = 'admin'
WHERE s.plan_id = p.id
  AND s.user_id = u.id
  AND p.kind = 'CONTAINER'
  AND (s.cpu_limit IS NULL OR s.memory_mb IS NULL OR s.disk_gb IS NULL);

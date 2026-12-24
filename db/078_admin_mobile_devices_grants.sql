-- 078 — Mobil yönetici eşleştirmesi yalnız API uygulama rolü üzerinden
-- çalışır. 077 tabloları oluşturdu fakat bu rolün CRUD iznini vermediği
-- için eşleştirme kodu oluşturma aşaması 503 ile düşüyordu.

GRANT SELECT, INSERT, UPDATE, DELETE ON admin_mobile_pairings TO hosting_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_mobile_devices TO hosting_app;

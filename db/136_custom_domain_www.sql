-- Özel alan adı bağlamada www kaydı artık isteğe bağlı: alt alan adları
-- (api.example.com) yalnızca kendi adını bağlar, çıplak alan adları (example.com)
-- varsayılan olarak www ile birlikte bağlanır. Mevcut kayıtlar apex + www
-- davranışını korur.
ALTER TABLE deployments
    ADD COLUMN IF NOT EXISTS custom_domain_www boolean NOT NULL DEFAULT true;

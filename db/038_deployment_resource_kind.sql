-- Normal kullanıcı dağıtımları Coolify application'dır. İçe aktarılan
-- yönetilen Compose kurulumları ise service olabilir; sağlayıcı uç noktası
-- seçimi için türü açıkça saklarız.
ALTER TABLE deployments
  ADD COLUMN IF NOT EXISTS coolify_resource_kind TEXT NOT NULL DEFAULT 'APPLICATION';

ALTER TABLE deployments
  DROP CONSTRAINT IF EXISTS deployments_coolify_resource_kind_check;

ALTER TABLE deployments
  ADD CONSTRAINT deployments_coolify_resource_kind_check
  CHECK (coolify_resource_kind IN ('APPLICATION', 'SERVICE'));

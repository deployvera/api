-- Bir dağıtımın Coolify'da ayrı kaynaklar olarak duran, fakat yaşam döngüsü
-- uygulamayla birlikte yönetilmesi gereken bileşenleri.
--
-- İsim/prefix eşleşmesi özellikle kullanılmıyor: aynı projedeki başka bir
-- müşterinin veritabanını yanlışlıkla durdurmak veri kaybına yol açabilir.
-- Yalnız bu tabloda açıkça sahipliği kurulmuş kaynaklar start/stop/restart
-- grubuna dahil edilir.
CREATE TABLE IF NOT EXISTS deployment_managed_resources (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id          UUID NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label                  TEXT NOT NULL,
    role                   TEXT NOT NULL,
    coolify_resource_kind  TEXT NOT NULL,
    coolify_resource_uuid  TEXT NOT NULL UNIQUE,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT deployment_managed_resources_kind_check
      CHECK (coolify_resource_kind IN ('DATABASE')),
    CONSTRAINT deployment_managed_resources_role_check
      CHECK (role IN ('POSTGRESQL', 'REDIS', 'MYSQL', 'MARIADB')),
    UNIQUE (deployment_id, role)
);

CREATE INDEX IF NOT EXISTS deployment_managed_resources_deployment_id_idx
  ON deployment_managed_resources (deployment_id);
CREATE INDEX IF NOT EXISTS deployment_managed_resources_user_id_idx
  ON deployment_managed_resources (user_id);

CREATE OR REPLACE FUNCTION deployment_managed_resources_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    owner UUID;
BEGIN
    SELECT d.user_id INTO owner
    FROM deployments d
    WHERE d.id = NEW.deployment_id;

    IF owner IS NULL OR owner <> NEW.user_id THEN
        RAISE EXCEPTION 'managed resource owner must match deployment owner';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployment_managed_resources_owner_guard_trigger
  ON deployment_managed_resources;
CREATE TRIGGER deployment_managed_resources_owner_guard_trigger
  BEFORE INSERT OR UPDATE ON deployment_managed_resources
  FOR EACH ROW EXECUTE FUNCTION deployment_managed_resources_owner_guard();

ALTER TABLE deployment_managed_resources ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON deployment_managed_resources TO hosting_app;

DROP POLICY IF EXISTS deployment_managed_resources_self
  ON deployment_managed_resources;
CREATE POLICY deployment_managed_resources_self
  ON deployment_managed_resources
  FOR SELECT TO hosting_app
  USING (user_id = app_current_user_id());


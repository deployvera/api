-- 265 — Yönetilen veritabanı da kendi motorumuzda (engine) çalışabilir; 262'nin veritabanı karşılığı.
-- Need: Coolify'ın yerine motoru koyuyoruz; hangi veritabanının nerede çalıştığı satırdan okunmalı. Mevcut satırlar COOLIFY kalır, hiçbir veri taşınmaz.
-- Design: managed_databases.runtime ('COOLIFY' varsayılan, 'ENGINE') + engine_workload_id (motordaki iş yükü, benzersiz). ENGINE satırının Coolify kopyası yoktur.
--   VALKEY yalnız motorda vardır. password_encrypted boş olabilir: motor yedekten açtığı veritabanına kendi parolasını verir ve bunu geri okutmaz.
--   Silinen ENGINE veritabanının logu da 264'teki gibi iş yükü adıyla temizlik kaydına girer.
--   engine_database_backup_targets / suspended_engine_databases: 251 ve 188'in ENGINE karşılıkları (o işlevler yalnız coolify_uuid'li satır döndürür); yalnız sunucu oturumu, sır dönmez.
-- Geri almak: önce ENGINE satırı kalmadığını doğrula (SELECT count(*) FROM managed_databases WHERE runtime = 'ENGINE' OR engine = 'VALKEY'); sonra
--   DROP FUNCTION engine_database_backup_targets(); DROP FUNCTION suspended_engine_databases(uuid); 263'teki managed_databases tetikleyicisini yeniden kur;
--   ALTER TABLE managed_databases ALTER COLUMN password_encrypted SET NOT NULL, DROP COLUMN engine_workload_id, DROP COLUMN runtime; 132'deki engine kısıtını yeniden kur.
SET lock_timeout = '3s';
ALTER TABLE managed_databases
    ADD COLUMN IF NOT EXISTS runtime text NOT NULL DEFAULT 'COOLIFY',
    ADD COLUMN IF NOT EXISTS engine_workload_id text,
    ALTER COLUMN password_encrypted DROP NOT NULL,
    DROP CONSTRAINT IF EXISTS managed_databases_engine_check,
    DROP CONSTRAINT IF EXISTS managed_databases_runtime_check,
    DROP CONSTRAINT IF EXISTS managed_databases_engine_workload_id_key,
    DROP CONSTRAINT IF EXISTS managed_databases_runtime_identity,
    ADD CONSTRAINT managed_databases_engine_check CHECK (engine IN ('POSTGRESQL', 'MONGODB', 'MYSQL', 'REDIS', 'VALKEY')),
    ADD CONSTRAINT managed_databases_runtime_check CHECK (runtime IN ('COOLIFY', 'ENGINE')),
    ADD CONSTRAINT managed_databases_engine_workload_id_key UNIQUE (engine_workload_id),
    -- Kimliksiz ENGINE satırı hiçbir çağrıyı yönlendiremez; parolasız ya da VALKEY satır yalnız motorda anlamlıdır.
    ADD CONSTRAINT managed_databases_runtime_identity CHECK (
        CASE runtime WHEN 'ENGINE' THEN engine_workload_id IS NOT NULL AND coolify_uuid IS NULL
                     ELSE password_encrypted IS NOT NULL AND engine <> 'VALKEY' END);

DROP TRIGGER IF EXISTS managed_databases_app_log_deletion ON managed_databases;
CREATE TRIGGER managed_databases_app_log_deletion AFTER DELETE ON managed_databases
    FOR EACH ROW EXECUTE FUNCTION record_app_log_deletion('coolify_uuid', 'engine_workload_id');

CREATE OR REPLACE FUNCTION engine_database_backup_targets()
RETURNS TABLE (id uuid, owner_id uuid, service_id uuid, name text, engine text, runtime text, engine_workload_id text, status text,
               created_at timestamptz, backup_offsite_since timestamptz, owner_email text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT m.id, m.user_id, m.service_id, m.name::text, m.engine::text, m.runtime, m.engine_workload_id, m.status::text,
         m.created_at, m.backup_offsite_since, u.email::text
  FROM managed_databases m JOIN users u ON u.id = m.user_id
  WHERE m.runtime = 'ENGINE' AND app_current_user_id() IS NULL
  ORDER BY m.created_at
$$;
REVOKE ALL ON FUNCTION engine_database_backup_targets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine_database_backup_targets() TO hosting_app;

CREATE OR REPLACE FUNCTION suspended_engine_databases(p_user_id uuid DEFAULT NULL)
RETURNS TABLE (account_id uuid, owner_id uuid, resource_kind text, resource_id uuid, engine_workload_id text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT u.id, s.user_id, 'DATABASE'::text, m.id, m.engine_workload_id
  FROM users u JOIN services s ON s.user_id = u.id JOIN managed_databases m ON m.service_id = s.id
  WHERE u.status IN ('SUSPENDED', 'BANNED') AND COALESCE(u.role, 'user') <> 'admin'
    AND (p_user_id IS NULL OR u.id = p_user_id)
    AND m.runtime = 'ENGINE' AND app_current_user_id() IS NULL
$$;
REVOKE ALL ON FUNCTION suspended_engine_databases(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION suspended_engine_databases(uuid) TO hosting_app;
RESET lock_timeout;

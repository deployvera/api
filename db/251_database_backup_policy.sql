-- 251 — Müşteri veritabanları için her zaman açık otomatik yedek: durum sütunları ve uzlaştırıcı için sunucu işlevi.
--
-- Yedeğin kendisi Coolify'ın yerel zamanlanmış yedeğidir (scheduled_database_backups); burada yalnız
-- panelin "dış kopya" bilgisini dürüst göstermek için bir zaman damgası tutulur:
--   backup_offsite_since: zamanlamaya dış depo (S3) eklendiği an. Daha eski yürütmelerin dış kopyası yoktur.
--   backup_checked_at:    son uzlaştırma turu (yalnız gözlem; davranışı etkilemez).
-- Eklemeli ve idempotenttir; mevcut satırlar NULL ile başlar. Geri almak için:
--   DROP FUNCTION database_backup_targets();
--   ALTER TABLE managed_databases DROP COLUMN backup_offsite_since, DROP COLUMN backup_checked_at;
SET lock_timeout = '3s';
ALTER TABLE managed_databases
  ADD COLUMN IF NOT EXISTS backup_offsite_since timestamptz,
  ADD COLUMN IF NOT EXISTS backup_checked_at timestamptz;

-- Uzlaştırıcı ve ops betiği için yedeklenebilir bütün müşteri veritabanları (Redis'in Coolify yedeği yoktur).
-- Yalnız sunucu bağlamından (kullanıcı kimliği ayarlanmamış) çağrılabilir; RLS'i bilerek aşar, kimlik bilgisi döndürmez.
CREATE OR REPLACE FUNCTION database_backup_targets()
RETURNS TABLE (
    id uuid,
    owner_id uuid,
    service_id uuid,
    name text,
    engine text,
    coolify_uuid text,
    status text,
    created_at timestamptz,
    backup_offsite_since timestamptz,
    owner_email text
)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT m.id, m.user_id, m.service_id, m.name::text, m.engine::text, m.coolify_uuid::text, m.status::text,
           m.created_at, m.backup_offsite_since, u.email::text
    FROM managed_databases m
    JOIN users u ON u.id = m.user_id
    WHERE m.coolify_uuid IS NOT NULL
      AND m.engine IN ('POSTGRESQL', 'MYSQL', 'MONGODB')
    ORDER BY m.created_at;
END;
$$;

REVOKE ALL ON FUNCTION database_backup_targets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION database_backup_targets() TO hosting_app;
RESET lock_timeout;

-- 252 — Proje yedekleri (PROJECT_BACKUPS_ENABLED, varsayılan KAPALI) ve yönetici yedek görünümü.
--
-- Üç parça:
--   project_config_snapshots: ortam değişkenleri + derleme ayarları + commit'in ŞİFRELİ anlık görüntüsü
--                             (ENCRYPTION_KEY ile AES-256-GCM, src/config/crypto.js). Satır sahibi RLS.
--   volume_backups:           host'taki gece off-site yedeğinin (scripts/ops/offsite-backup.sh) her named volume için
--                             yazdığı dizin satırı. Arşiv dosyası şifreli uzak depodadır; burada yalnız ad/boyut/yol.
--   volume_restore_requests:  müşterinin dosya geri yükleme isteği; host'taki customer-volume-restore.sh işler.
-- managed_databases'e saatlik uzlaştırıcının bulduğu son yedek durumu eklenir (yönetici listesi tek sorgu olsun).
-- Eklemeli ve idempotenttir. Geri almak için: DROP FUNCTION project_volume_backups(text), admin_backup_overview(),
--   project_backup_targets(integer), database_backup_save_health(uuid, text, timestamptz, bigint);
--   DROP TABLE volume_restore_requests, volume_backups, project_config_snapshots;
--   ALTER TABLE managed_databases DROP COLUMN backup_state, DROP COLUMN backup_last_success_at, DROP COLUMN backup_last_size_bytes;
SET lock_timeout = '3s';

ALTER TABLE managed_databases
  ADD COLUMN IF NOT EXISTS backup_state text,
  ADD COLUMN IF NOT EXISTS backup_last_success_at timestamptz,
  ADD COLUMN IF NOT EXISTS backup_last_size_bytes bigint;

CREATE TABLE IF NOT EXISTS project_config_snapshots (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    deployment_id  uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    kind           text NOT NULL CHECK (kind IN ('MANUAL', 'SCHEDULED', 'PRE_RESTORE')),
    commit_sha     text CHECK (commit_sha IS NULL OR commit_sha ~ '^[0-9a-f]{7,64}$'),
    env_count      integer NOT NULL CHECK (env_count >= 0),
    payload_enc    text NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_config_snapshots_deployment_idx ON project_config_snapshots (deployment_id, created_at DESC);
ALTER TABLE project_config_snapshots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS project_config_snapshots_self ON project_config_snapshots;
CREATE POLICY project_config_snapshots_self ON project_config_snapshots
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
GRANT SELECT, INSERT, DELETE ON project_config_snapshots TO hosting_app;

-- Host yazar (sahip rolüyle psql); API yalnız aşağıdaki SECURITY DEFINER işlevlerle okur.
CREATE TABLE IF NOT EXISTS volume_backups (
    id           bigserial PRIMARY KEY,
    stamp        text NOT NULL CHECK (stamp ~ '^[0-9]{8}T[0-9]{6}Z$'),
    volume       text NOT NULL CHECK (volume ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$'),
    size_bytes   bigint NOT NULL CHECK (size_bytes >= 0),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (stamp, volume)
);
CREATE INDEX IF NOT EXISTS volume_backups_volume_idx ON volume_backups (volume, stamp DESC);
REVOKE ALL ON volume_backups FROM hosting_app;

CREATE TABLE IF NOT EXISTS volume_restore_requests (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    deployment_id  uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    volume         text NOT NULL CHECK (volume ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$'),
    stamp          text NOT NULL CHECK (stamp ~ '^[0-9]{8}T[0-9]{6}Z$'),
    status         text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'RUNNING', 'DONE', 'FAILED')),
    error          text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);
-- Aynı volume için aynı anda tek açık istek.
CREATE UNIQUE INDEX IF NOT EXISTS volume_restore_requests_open_idx ON volume_restore_requests (volume) WHERE status IN ('REQUESTED', 'RUNNING');
ALTER TABLE volume_restore_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS volume_restore_requests_self ON volume_restore_requests;
CREATE POLICY volume_restore_requests_self ON volume_restore_requests
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
GRANT SELECT, INSERT ON volume_restore_requests TO hosting_app;

-- Bir Coolify kaynağının volume yedekleri. Çağıran, kaynağın sahibi olduğunu ÖNCE RLS ile doğrulamış olmalı
-- (src/lib/project-backups.js findDeployment); bu yüzden yalnız sunucu bağlamından çağrılabilir.
-- Coolify volume adları kaynak uuid'i ile başlar (uygulama: "<uuid>-ad", servis: "<uuid>_ad").
CREATE OR REPLACE FUNCTION project_volume_backups(p_resource_uuid text)
RETURNS TABLE (stamp text, volume text, size_bytes bigint)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ADMIN_SERVER_ONLY'; END IF;
    IF p_resource_uuid IS NULL OR p_resource_uuid !~ '^[A-Za-z0-9]{8,64}$' THEN RETURN; END IF;
    RETURN QUERY
    SELECT b.stamp, b.volume, b.size_bytes FROM volume_backups b
    WHERE left(b.volume, length(p_resource_uuid) + 1) IN (p_resource_uuid || '-', p_resource_uuid || '_')
    ORDER BY b.stamp DESC, b.volume
    LIMIT 500;
END;
$$;

-- Yönetici görünümü: müşteri başına veritabanı yedek durumu, son dosya yedeği ve depolama kullanımı.
-- Rota admin.requireAdminRead ile korunur; işlev ayrıca yalnız sunucu bağlamında çalışır.
CREATE OR REPLACE FUNCTION admin_backup_overview()
RETURNS TABLE (
    user_id uuid, email text,
    databases integer, databases_ok integer, databases_problem integer,
    database_last_success_at timestamptz, database_bytes bigint,
    volumes integer, volume_last_stamp text, volume_bytes bigint,
    config_snapshots integer, config_last_at timestamptz,
    open_restore_requests integer, failed_restore_requests integer
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ADMIN_SERVER_ONLY'; END IF;
    RETURN QUERY
    WITH latest AS (SELECT max(b.stamp) AS stamp FROM volume_backups b),
    owned_volumes AS (
        SELECT DISTINCT d.user_id, b.volume, b.size_bytes, b.stamp
        FROM volume_backups b
        JOIN latest l ON b.stamp = l.stamp
        JOIN deployments d ON d.coolify_app_uuid IS NOT NULL
          AND left(b.volume, length(d.coolify_app_uuid) + 1) IN (d.coolify_app_uuid || '-', d.coolify_app_uuid || '_')
    ),
    db AS (
        SELECT m.user_id, count(*)::int AS n,
               count(*) FILTER (WHERE m.backup_state = 'ok')::int AS ok,
               count(*) FILTER (WHERE m.backup_state IN ('failing', 'stale', 'not_configured'))::int AS problem,
               max(m.backup_last_success_at) AS last_success,
               coalesce(sum(m.backup_last_size_bytes), 0)::bigint AS bytes
        FROM managed_databases m
        WHERE m.coolify_uuid IS NOT NULL AND m.engine IN ('POSTGRESQL', 'MYSQL', 'MONGODB')
        GROUP BY m.user_id
    ),
    vol AS (
        SELECT v.user_id, count(*)::int AS n, max(v.stamp) AS last_stamp, coalesce(sum(v.size_bytes), 0)::bigint AS bytes
        FROM owned_volumes v GROUP BY v.user_id
    ),
    cfg AS (
        SELECT c.user_id, count(*)::int AS n, max(c.created_at) AS last_at FROM project_config_snapshots c GROUP BY c.user_id
    ),
    req AS (
        SELECT r.user_id,
               count(*) FILTER (WHERE r.status IN ('REQUESTED', 'RUNNING'))::int AS open,
               count(*) FILTER (WHERE r.status = 'FAILED' AND r.updated_at > now() - interval '30 days')::int AS failed
        FROM volume_restore_requests r GROUP BY r.user_id
    ),
    ids AS (SELECT db.user_id FROM db UNION SELECT vol.user_id FROM vol UNION SELECT cfg.user_id FROM cfg UNION SELECT req.user_id FROM req)
    SELECT u.id, u.email::text,
           coalesce(db.n, 0), coalesce(db.ok, 0), coalesce(db.problem, 0), db.last_success, coalesce(db.bytes, 0)::bigint,
           coalesce(vol.n, 0), vol.last_stamp, coalesce(vol.bytes, 0)::bigint,
           coalesce(cfg.n, 0), cfg.last_at,
           coalesce(req.open, 0), coalesce(req.failed, 0)
    FROM ids JOIN users u ON u.id = ids.user_id
    LEFT JOIN db ON db.user_id = u.id
    LEFT JOIN vol ON vol.user_id = u.id
    LEFT JOIN cfg ON cfg.user_id = u.id
    LEFT JOIN req ON req.user_id = u.id
    ORDER BY coalesce(db.problem, 0) + coalesce(req.failed, 0) DESC, u.email;
END;
$$;

-- Saatlik uzlaştırıcı son yedek durumunu yazar (yalnız sunucu bağlamı).
CREATE OR REPLACE FUNCTION database_backup_save_health(p_id uuid, p_state text, p_last_success timestamptz, p_size bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER VOLATILE SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ADMIN_SERVER_ONLY'; END IF;
    UPDATE managed_databases
       SET backup_state = left(p_state, 32), backup_last_success_at = p_last_success,
           backup_last_size_bytes = p_size, backup_checked_at = now()
     WHERE id = p_id;
END;
$$;

-- Günlük ayar anlık görüntüsü turu: son anlık görüntüsü p_hours saatten eski (ya da hiç olmayan) dağıtımlar.
CREATE OR REPLACE FUNCTION project_backup_targets(p_hours integer)
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ADMIN_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT d.id, d.user_id FROM deployments d
    WHERE d.coolify_app_uuid IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM project_config_snapshots c
                      WHERE c.deployment_id = d.id AND c.created_at > now() - make_interval(hours => greatest(p_hours, 1)))
    ORDER BY d.created_at
    LIMIT 500;
END;
$$;

REVOKE ALL ON FUNCTION project_backup_targets(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION project_backup_targets(integer) TO hosting_app;
REVOKE ALL ON FUNCTION project_volume_backups(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_backup_overview() FROM PUBLIC;
REVOKE ALL ON FUNCTION database_backup_save_health(uuid, text, timestamptz, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION project_volume_backups(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_backup_overview() TO hosting_app;
GRANT EXECUTE ON FUNCTION database_backup_save_health(uuid, text, timestamptz, bigint) TO hosting_app;
RESET lock_timeout;

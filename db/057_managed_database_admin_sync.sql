-- Coolify'da yaşam döngüsü bir dağıtıma bağlanmış PostgreSQL kaynağının
-- Adminer bağlantısıyla birebir eşleşmesi. Parola yine yalnız şifreli
-- `password_encrypted` alanında saklanır; Coolify UUID'si tekrar tekrar
-- aynı kaydı üretmemek ve parola rotasyonunda güvenli upsert için tutulur.
ALTER TABLE database_connections
  ADD COLUMN IF NOT EXISTS coolify_resource_uuid TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS database_connections_coolify_resource_uuid_uidx
  ON database_connections (coolify_resource_uuid)
  WHERE coolify_resource_uuid IS NOT NULL;

CREATE OR REPLACE FUNCTION sync_managed_database_connection(
    p_user_id UUID,
    p_service_id UUID,
    p_deployment_id UUID,
    p_coolify_resource_uuid TEXT,
    p_label TEXT,
    p_engine TEXT,
    p_host TEXT,
    p_port INTEGER,
    p_database_name TEXT,
    p_username TEXT,
    p_password_encrypted TEXT
)
RETURNS database_connections
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    result database_connections;
BEGIN
    IF p_engine <> 'pgsql' THEN
        RAISE EXCEPTION 'managed Adminer sync supports PostgreSQL only';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM deployment_managed_resources r
        JOIN deployments d ON d.id = r.deployment_id
        WHERE r.coolify_resource_uuid = p_coolify_resource_uuid
          AND r.coolify_resource_kind = 'DATABASE'
          AND r.role = 'POSTGRESQL'
          AND r.user_id = p_user_id
          AND d.id = p_deployment_id
          AND d.service_id = p_service_id
    ) THEN
        RAISE EXCEPTION 'managed database ownership mismatch';
    END IF;

    INSERT INTO database_connections (
        user_id, service_id, deployment_id, coolify_resource_uuid,
        label, engine, host, port, database_name, username,
        password_encrypted, updated_at
    )
    VALUES (
        p_user_id, p_service_id, p_deployment_id, p_coolify_resource_uuid,
        p_label, p_engine, p_host, p_port, p_database_name, p_username,
        p_password_encrypted, NOW()
    )
    ON CONFLICT (coolify_resource_uuid) WHERE coolify_resource_uuid IS NOT NULL
    DO UPDATE SET
        user_id = EXCLUDED.user_id,
        service_id = EXCLUDED.service_id,
        deployment_id = EXCLUDED.deployment_id,
        label = EXCLUDED.label,
        engine = EXCLUDED.engine,
        host = EXCLUDED.host,
        port = EXCLUDED.port,
        database_name = EXCLUDED.database_name,
        username = EXCLUDED.username,
        password_encrypted = EXCLUDED.password_encrypted,
        updated_at = NOW()
    RETURNING * INTO result;

    RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION sync_managed_database_connection(
    UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sync_managed_database_connection(
    UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT
) TO hosting_app;

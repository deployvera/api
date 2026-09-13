-- 031 — Paylaşımlı Adminer üzerinden veritabanı yönetimi.
--
-- Ürün kararı (bkz. DATA_ADDONS_DESIGN.md "Veritabanı yönetim erişimi"):
-- tek, herkese açık bir Adminer kullanıcıdan sunucu adresi ALMAZ — SSRF ve
-- müşteriler arası sızma riski taşırdı. Bunun yerine:
--   1) bağlantı bilgisi (host/port/kullanıcı/şifre) burada, yalnızca
--      OPERATÖR tarafından doğrulanıp kaydedilir (bkz. admin route'ları),
--   2) müşteri panelden "Veritabanını yönet" dediğinde KENDİ kaydından tek
--      kullanımlık, kısa ömürlü bir bilet üretilir (bkz. lib/database-
--      connections.js issueSession), Adminer bu bileti PHP tarafında
--      çözüp otomatik giriş yapar; müşteri host/port hiç görmez/girmez.
--
-- Şifre AES-256-GCM ile (config/crypto.js) şifrelenir; düz metin yalnızca
-- bilet çözümlenirken, çok kısa ömürlü olarak Redis'te durur.

CREATE TABLE IF NOT EXISTS database_connections (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Hangi hizmete bağlı: hizmet askıya alınınca (ödeme gecikmesi ya da
    -- deneme süresi bitimi) erişim de kesilsin diye (bkz. issueSession).
    service_id        UUID REFERENCES services(id) ON DELETE CASCADE,
    deployment_id     UUID REFERENCES deployments(id) ON DELETE SET NULL,
    -- Müşteriye panelde gösterilen ad ("Uygulama veritabanı" gibi).
    label             TEXT,
    -- Adminer'ın driver adıyla birebir: pgsql | mysql.
    engine            TEXT NOT NULL,
    host              TEXT NOT NULL,
    port              INTEGER NOT NULL,
    database_name     TEXT NOT NULL,
    username          TEXT NOT NULL,
    password_encrypted TEXT NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT database_connections_engine_check CHECK (engine IN ('pgsql', 'mysql')),
    CONSTRAINT database_connections_port_check CHECK (port BETWEEN 1 AND 65535)
);

CREATE INDEX IF NOT EXISTS database_connections_user_id_idx    ON database_connections (user_id);
CREATE INDEX IF NOT EXISTS database_connections_service_id_idx ON database_connections (service_id);

-- Yalnızca sahibi kendi satırını OKUYABİLİR (panelde "veritabanlarım"
-- listesi). Satır ekleme/silme/değiştirme normal kullanıcıya hiç
-- açılmıyor — yalnızca aşağıdaki SECURITY DEFINER admin fonksiyonlarından
-- geçiyor (bkz. db/015_admin_management.sql'deki aynı desen). Böylece bir
-- müşteri kendi adına başka birinin (ya da rastgele bir dahili adresin)
-- bağlantı bilgisini kaydedip Adminer'dan o hedefe erişemez.
ALTER TABLE database_connections ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON database_connections TO hosting_app;

DROP POLICY IF EXISTS database_connections_self ON database_connections;
CREATE POLICY database_connections_self ON database_connections
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

-- ------------------------------------------------------------ admin uçları ----

/** Yeni bağlantı kaydı — yalnızca operatör (requireAdminReauth) çağırır. */
CREATE OR REPLACE FUNCTION admin_create_database_connection(
    p_user_id UUID,
    p_service_id UUID,
    p_deployment_id UUID,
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
    IF p_engine NOT IN ('pgsql', 'mysql') THEN
        RAISE EXCEPTION 'geçersiz motor: %', p_engine;
    END IF;

    INSERT INTO database_connections (
        user_id, service_id, deployment_id, label, engine,
        host, port, database_name, username, password_encrypted
    )
    VALUES (
        p_user_id, p_service_id, p_deployment_id, p_label, p_engine,
        p_host, p_port, p_database_name, p_username, p_password_encrypted
    )
    RETURNING * INTO result;

    RETURN result;
END;
$$;

/** Kayıtlı bağlantıyı siler — yalnızca operatör. */
CREATE OR REPLACE FUNCTION admin_delete_database_connection(p_id UUID)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    DELETE FROM database_connections WHERE id = p_id;
    RETURN FOUND;
END;
$$;

/** Bir hizmete bağlı kayıtların yönetici listesi (şifre HARİÇ). */
CREATE OR REPLACE FUNCTION admin_list_database_connections(p_service_id UUID)
RETURNS TABLE (
    id UUID, user_id UUID, service_id UUID, deployment_id UUID, label TEXT,
    engine TEXT, host TEXT, port INTEGER, database_name TEXT, username TEXT,
    created_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT id, user_id, service_id, deployment_id, label, engine, host, port,
           database_name, username, created_at
    FROM database_connections
    WHERE service_id = p_service_id
    ORDER BY created_at DESC;
$$;

-- ------------------------------------------------------------ oturum çözümü ----

/**
 * Bilet üretirken şifreyi çözmek için gereken TEK satır — kullanıcı
 * bağlamı/RLS'i BİLEREK aşıyor (SECURITY DEFINER). Yalnızca sahiplik ve
 * hizmet durumu Node tarafında doğrulandıktan SONRA çağrılır (bkz.
 * lib/database-connections.js issueSession); doğrudan HTTP'den erişilebilir
 * bir uç noktası yok.
 */
CREATE OR REPLACE FUNCTION admin_get_database_connection_secret(p_id UUID)
RETURNS database_connections
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT * FROM database_connections WHERE id = p_id;
$$;

/**
 * Operatör bir hizmete bağlantı kaydederken hizmetin gerçek sahibini
 * (user_id) bulmak için — `services` RLS'i admin bağlamında zaten
 * kimseye satır döndürmez, bu yüzden ayrı bir SECURITY DEFINER fonksiyon.
 */
CREATE OR REPLACE FUNCTION admin_get_service_owner(p_service_id UUID)
RETURNS UUID
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT user_id FROM services WHERE id = p_service_id;
$$;

REVOKE ALL ON FUNCTION admin_create_database_connection(UUID, UUID, UUID, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_delete_database_connection(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_database_connections(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_database_connection_secret(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_service_owner(UUID) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION admin_create_database_connection(UUID, UUID, UUID, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_delete_database_connection(UUID) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_database_connections(UUID) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_database_connection_secret(UUID) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_service_owner(UUID) TO hosting_app;

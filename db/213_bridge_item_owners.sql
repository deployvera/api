-- 213 — Örnek Workspace: pm2 süreçlerinin / Windows servislerinin bir panel kullanıcısına atanması.
-- Yalnız INTERNAL_MODE=true kurulumunda uçlar açıktır; diğer kurulumlarda tablo boş kalır.
--
-- Bir öğe (makine + tür + ad) en fazla bir sahibe atanır. Yönetici yazması ve çapraz kullanıcı okuması
-- SECURITY DEFINER fonksiyonlarından geçer (yalnız sunucu bağlamı: kullanıcı kimliği ayarlı değilken).
-- Kullanıcı yalnız kendi satırlarını okur (RLS), yazamaz.
--
-- Geri almak: DROP FUNCTION admin_list_bridge_item_owners(text);
--             DROP FUNCTION admin_set_bridge_item_owner(text, text, text, uuid, uuid);
--             DROP FUNCTION admin_bulk_set_bridge_item_owners(text, text, text[], uuid, uuid);
--             DROP TABLE bridge_item_owners;

CREATE TABLE IF NOT EXISTS bridge_item_owners (
    host_id      text NOT NULL,
    kind         text NOT NULL CHECK (kind IN ('pm2', 'winsvc')),
    name         text NOT NULL,
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assigned_by  uuid,
    assigned_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (host_id, kind, name)
);

CREATE INDEX IF NOT EXISTS bridge_item_owners_user_idx ON bridge_item_owners (user_id);

ALTER TABLE bridge_item_owners ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bridge_item_owners_self_read ON bridge_item_owners;
CREATE POLICY bridge_item_owners_self_read ON bridge_item_owners
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());
REVOKE ALL ON bridge_item_owners FROM PUBLIC;
GRANT SELECT ON bridge_item_owners TO hosting_app;

-- Bir makinedeki tüm atamalar (sahip bilgisiyle).
CREATE OR REPLACE FUNCTION admin_list_bridge_item_owners(p_host text)
RETURNS TABLE (host_id text, kind text, name text, user_id uuid, user_name text, user_email text)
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
    SELECT o.host_id, o.kind, o.name, o.user_id, u.name::text, u.email::text
    FROM bridge_item_owners o JOIN users u ON u.id = o.user_id
    WHERE o.host_id = p_host;
END;
$$;

-- Atar (p_user dolu, ACTIVE olmalı) ya da temizler (p_user NULL). Döner: 1 = yazıldı, 0 = temizlenecek bir şey yoktu.
CREATE OR REPLACE FUNCTION admin_set_bridge_item_owner(p_host text, p_kind text, p_name text, p_user uuid, p_by uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    affected integer;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    IF p_user IS NULL THEN
        DELETE FROM bridge_item_owners WHERE host_id = p_host AND kind = p_kind AND name = p_name;
        GET DIAGNOSTICS affected = ROW_COUNT;
        RETURN affected;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'USER_NOT_ACTIVE';
    END IF;
    INSERT INTO bridge_item_owners (host_id, kind, name, user_id, assigned_by, assigned_at)
    VALUES (p_host, p_kind, p_name, p_user, p_by, now())
    ON CONFLICT (host_id, kind, name)
    DO UPDATE SET user_id = EXCLUDED.user_id, assigned_by = EXCLUDED.assigned_by, assigned_at = now();
    RETURN 1;
END;
$$;

-- Verilen adların hepsini tek kullanıcıya atar (tek işlem). Döner: atanan sayısı.
CREATE OR REPLACE FUNCTION admin_bulk_set_bridge_item_owners(p_host text, p_kind text, p_names text[], p_user uuid, p_by uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    affected integer;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'USER_NOT_ACTIVE';
    END IF;
    INSERT INTO bridge_item_owners (host_id, kind, name, user_id, assigned_by, assigned_at)
    SELECT p_host, p_kind, n, p_user, p_by, now() FROM unnest(p_names) AS n
    ON CONFLICT (host_id, kind, name)
    DO UPDATE SET user_id = EXCLUDED.user_id, assigned_by = EXCLUDED.assigned_by, assigned_at = now();
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END;
$$;

REVOKE ALL ON FUNCTION admin_list_bridge_item_owners(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_set_bridge_item_owner(text, text, text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_bulk_set_bridge_item_owners(text, text, text[], uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_bridge_item_owners(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_set_bridge_item_owner(text, text, text, uuid, uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_bulk_set_bridge_item_owners(text, text, text[], uuid, uuid) TO hosting_app;

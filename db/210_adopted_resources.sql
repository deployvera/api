-- 210 — Örnek Workspace: çalışan bir Coolify kaynağını (n8n, GlitchTip, Uptime Kuma ...) bir panel kullanıcısına bağlama.
-- Yalnız INTERNAL_MODE=true kurulumunda yönetici uçlarından kullanılır; diğer kurulumlarda sütun false kalır.
--
-- "adopted" satır, panelde kullanıcının kendi uygulaması gibi görünür ama kaynağın sahibi platformdur:
--   * uygulama kotasını tüketmez,
--   * kullanıcı silemez (Coolify'daki gerçek servisi yok etmesin),
--   * kaynak limitleri / alan adı / kaynak değişiklikleri panelden yapılamaz.
-- coolify_app_uuid zaten UNIQUE (005): aynı kaynak iki kez bağlanamaz.
-- Okuma/yazma RLS'e takılmasın diye çapraz kullanıcı işlemleri SECURITY DEFINER fonksiyonlarından geçer
-- (admin_list_account_deployments ile aynı desen: yalnız sunucu bağlamı, kullanıcı kimliği ayarlanmamış).
--
-- Geri almak: DROP FUNCTION admin_adopted_linked_uuids(); DROP FUNCTION admin_list_adopted();
--             DROP FUNCTION admin_detach_adopted(uuid); ALTER TABLE deployments DROP COLUMN adopted;

ALTER TABLE deployments ADD COLUMN IF NOT EXISTS adopted boolean NOT NULL DEFAULT false;

-- Bağlı olan tüm Coolify kimlikleri (bağlanabilir kaynak listesini süzmek için).
CREATE OR REPLACE FUNCTION admin_adopted_linked_uuids()
RETURNS TABLE (coolify_app_uuid text)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    RETURN QUERY SELECT d.coolify_app_uuid::text FROM deployments d WHERE d.coolify_app_uuid IS NOT NULL;
END;
$$;

-- Bağlanmış kaynaklar (kullanıcı bilgisiyle).
CREATE OR REPLACE FUNCTION admin_list_adopted()
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, user_name text, name text, status text,
    domain text, coolify_app_uuid text, coolify_resource_kind text, created_at timestamptz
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
    SELECT d.id, d.user_id, u.email::text, u.name::text, d.name::text, d.status::text,
           d.domain::text, d.coolify_app_uuid::text, d.coolify_resource_kind::text, d.created_at
    FROM deployments d JOIN users u ON u.id = d.user_id
    WHERE d.adopted = true
    ORDER BY d.created_at DESC;
END;
$$;

-- Bağlantıyı kaldırır: YALNIZ panel satırını siler (adopted = true olanı); Coolify'a dokunmaz.
CREATE OR REPLACE FUNCTION admin_detach_adopted(p_id uuid)
RETURNS TABLE (id uuid, user_id uuid, name text, coolify_app_uuid text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'ADMIN_SERVER_ONLY';
    END IF;
    RETURN QUERY
    DELETE FROM deployments d
    WHERE d.id = p_id AND d.adopted = true
    RETURNING d.id, d.user_id, d.name::text, d.coolify_app_uuid::text;
END;
$$;

REVOKE ALL ON FUNCTION admin_adopted_linked_uuids() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_adopted() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_detach_adopted(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_adopted_linked_uuids() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_adopted() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_detach_adopted(uuid) TO hosting_app;

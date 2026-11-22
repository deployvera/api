-- 177 — Freemium yükseltme e-postası kişiselleştirmesi: kullanıcının en son canlı projesinin adı.
-- Yalnızca sunucu (kullanıcı bağlamı yokken) çağırabilir; RLS'i güvenli biçimde aşar.
CREATE OR REPLACE FUNCTION freemium_upsell_context(p_user_id uuid)
RETURNS TABLE (project_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'FREEMIUM_UPSELL_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT d.name::text
    FROM deployments d
    WHERE d.user_id = p_user_id AND d.status = 'LIVE'
    ORDER BY d.updated_at DESC NULLS LAST
    LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION freemium_upsell_context(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION freemium_upsell_context(uuid) TO hosting_app;

-- 230 — Hata takibi: yalnız operatör (yönetici) için salt-okunur kullanım görünümü.
-- Neden: sahip, hata takibini kimin, hangi hizmette, ne kadar kullandığını izlemek ister. Tablo (db/229) sunucu tarafıdır ve
-- uygulama rolüne doğrudan yetki yoktur; bu iki fonksiyon yalnız kullanıcı bağlamı OLMAYAN (sunucu/yönetici MCP) oturumdan
-- çalışır. E-posta yalnız yönetici ucuna/MCP'ye gider (MCP maskeler); DSN anahtarı (key_public) ve organizasyon adı DÖNMEZ.
-- Geri almak: DROP FUNCTION error_tracking_admin_totals(), error_tracking_admin_list(integer, integer);

CREATE OR REPLACE FUNCTION error_tracking_admin_totals()
RETURNS TABLE (enabled_count integer, active_count integer, suspended_count integer, enabled_last_7d integer, by_plan jsonb)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT
        (SELECT count(*)::integer FROM service_error_tracking),
        (SELECT count(*)::integer FROM service_error_tracking WHERE status = 'active'),
        (SELECT count(*)::integer FROM service_error_tracking WHERE status = 'suspended'),
        (SELECT count(*)::integer FROM service_error_tracking WHERE created_at >= NOW() - interval '7 days'),
        COALESCE((SELECT jsonb_object_agg(g.plan_id, g.n) FROM (
            SELECT s.plan_id::text AS plan_id, count(*)::integer AS n
            FROM service_error_tracking t JOIN services s ON s.id = t.service_id
            GROUP BY s.plan_id
        ) g), '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION error_tracking_admin_list(p_limit integer DEFAULT 50, p_offset integer DEFAULT 0)
RETURNS TABLE (
    service_id uuid, service_label text, email text, plan_id text, is_trial boolean, service_status text,
    tracking_status text, enabled_at timestamptz, org_slug text, project_slug text
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT t.service_id, s.label::text, u.email::text, s.plan_id::text, s.is_trial, s.status::text,
           t.status, t.created_at, t.org_slug, t.project_slug
    FROM service_error_tracking t
    JOIN services s ON s.id = t.service_id
    JOIN users u ON u.id = s.user_id
    ORDER BY t.created_at DESC, t.service_id
    LIMIT greatest(1, least(COALESCE(p_limit, 50), 100))
    OFFSET greatest(0, least(COALESCE(p_offset, 0), 100000));
END;
$$;

REVOKE ALL ON FUNCTION error_tracking_admin_totals() FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_admin_list(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION error_tracking_admin_totals() TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_admin_list(integer, integer) TO hosting_app;

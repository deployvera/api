-- 256 — Motor yönetim arayüzü: Coolify kaynak uuid'lerinden DeployVera sahibini bulma.
-- POST /internal/engine/owners bu fonksiyonu tek sorguyla çağırır (RLS'i aşmak gerekir; sahibi çok kullanıcılı).
-- Yalnız sunucu bağlamında çalışır (kullanıcı kimliği ayarlıyken ADMIN_SERVER_ONLY). Sır döndürmez.
-- Geri almak: DROP FUNCTION engine_owner_lookup(text[]);
CREATE OR REPLACE FUNCTION engine_owner_lookup(p_uuids text[])
RETURNS TABLE (resource_uuid text, kind text, user_id uuid, user_email text, service_label text, plan_id text, plan_name jsonb, project text)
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
    -- Uygulamalar ve Coolify servisleri (compose): deployments.coolify_app_uuid.
    SELECT d.coolify_app_uuid, lower(d.coolify_resource_kind), d.user_id, u.email::text, s.label::text, s.plan_id, p.name, d.name::text
    FROM deployments d
    JOIN users u ON u.id = d.user_id
    JOIN services s ON s.id = d.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE d.coolify_app_uuid = ANY (p_uuids)
    UNION ALL
    -- Müşterinin açtığı yönetilen veritabanları.
    SELECT md.coolify_uuid, 'database'::text, md.user_id, u.email::text, s.label::text, s.plan_id, p.name, md.name::text
    FROM managed_databases md
    JOIN users u ON u.id = md.user_id
    JOIN services s ON s.id = md.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE md.coolify_uuid = ANY (p_uuids)
    UNION ALL
    -- Bir dağıtıma bağlı yönetilen kaynaklar (PostgreSQL/Redis/...).
    SELECT r.coolify_resource_uuid, 'database'::text, r.user_id, u.email::text, s.label::text, s.plan_id, p.name, d.name::text
    FROM deployment_managed_resources r
    JOIN deployments d ON d.id = r.deployment_id
    JOIN users u ON u.id = r.user_id
    JOIN services s ON s.id = d.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE r.coolify_resource_uuid = ANY (p_uuids)
    UNION ALL
    -- Müşterinin bağladığı Coolify veritabanı bağlantıları.
    SELECT c.coolify_resource_uuid, 'database'::text, c.user_id, u.email::text, s.label::text, s.plan_id, p.name, d.name::text
    FROM database_connections c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN services s ON s.id = c.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    LEFT JOIN deployments d ON d.id = c.deployment_id
    WHERE c.coolify_resource_uuid = ANY (p_uuids);
END;
$$;
REVOKE ALL ON FUNCTION engine_owner_lookup(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION engine_owner_lookup(text[]) TO hosting_app;

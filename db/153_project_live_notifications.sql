-- Yönetici "proje yayında" e-postaları için tekrar koruması. Her (proje, olay)
-- çifti için en fazla bir satır yazılır; satır yazılabildiği için e-posta
-- gönderilir. Olaylar: PROJECT_LIVE (projenin ilk başarılı yayını) ve FIRST_LIVE
-- (kullanıcının ilk projesi). Sunucuya özel: uygulama rolü tabloya yalnız
-- aşağıdaki SECURITY DEFINER fonksiyonla ulaşır.
CREATE TABLE IF NOT EXISTS project_live_notifications (
    deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    event text NOT NULL CHECK (event IN ('FIRST_LIVE', 'PROJECT_LIVE')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (deployment_id, event)
);
ALTER TABLE project_live_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON project_live_notifications FROM PUBLIC, hosting_app;

-- Bu özellik öncesinde yayına çıkmış projeler için geriye dönük e-posta
-- gelmesin: yayın kanıtı olan her mevcut proje işaretlenir. Yönetici hesapları
-- zaten bildirim dışıdır.
INSERT INTO project_live_notifications (deployment_id, event)
SELECT d.id, 'PROJECT_LIVE'
FROM deployments d
WHERE d.status = 'LIVE' OR d.last_deployed_at IS NOT NULL
ON CONFLICT DO NOTHING;

-- Olayı atomik olarak talep eder ve e-postada gösterilecek güvenli alanları döndürür.
-- Satır dönmezse e-posta gönderilmez (tekrar, yönetici hesabı, bilinmeyen proje).
-- Sırlar, ortam değişkenleri ve günlükler bu fonksiyondan çıkmaz.
CREATE OR REPLACE FUNCTION claim_project_live_notification(p_deployment_id uuid)
RETURNS TABLE (
    event text,
    user_email text,
    user_name text,
    plan_name text,
    project_name text,
    repo_url text,
    branch text,
    build_pack text,
    domain text,
    custom_domain text,
    signed_up_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    dep record;
    inserted integer;
    is_first boolean;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'PROJECT_LIVE_NOTIFICATION_SERVER_ONLY';
    END IF;

    SELECT d.id, d.user_id, d.name, d.repo_url, d.branch, d.build_pack, d.domain, d.custom_domain,
           u.email::text AS email, concat_ws(' ', u.name, u.surname) AS full_name,
           u.role, u.created_at AS signed_up_at,
           coalesce(p.name->>'tr', p.name->>'en', s.plan_id) AS plan_name
    INTO dep
    FROM deployments d
    JOIN users u ON u.id = d.user_id
    LEFT JOIN services s ON s.id = d.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE d.id = p_deployment_id;

    IF NOT FOUND OR dep.role IS NOT DISTINCT FROM 'admin' THEN
        RETURN;
    END IF;

    -- Aynı kullanıcının iki projesi aynı anda yayına çıkarsa "ilk" yalnız biri olsun.
    PERFORM pg_advisory_xact_lock(hashtextextended('project_live:' || dep.user_id::text, 0));

    INSERT INTO project_live_notifications (deployment_id, event)
    VALUES (p_deployment_id, 'PROJECT_LIVE')
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted = 0 THEN
        RETURN;
    END IF;

    is_first := NOT EXISTS (
        SELECT 1 FROM project_live_notifications n
        JOIN deployments d2 ON d2.id = n.deployment_id
        WHERE d2.user_id = dep.user_id AND n.event = 'PROJECT_LIVE' AND n.deployment_id <> p_deployment_id
    );
    IF is_first THEN
        INSERT INTO project_live_notifications (deployment_id, event)
        VALUES (p_deployment_id, 'FIRST_LIVE') ON CONFLICT DO NOTHING;
    END IF;

    RETURN QUERY SELECT
        CASE WHEN is_first THEN 'FIRST_LIVE' ELSE 'PROJECT_LIVE' END,
        dep.email, nullif(btrim(dep.full_name), ''), dep.plan_name, dep.name, dep.repo_url,
        dep.branch, dep.build_pack, dep.domain, dep.custom_domain, dep.signed_up_at;
END;
$$;
REVOKE ALL ON FUNCTION claim_project_live_notification(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_project_live_notification(uuid) TO hosting_app;

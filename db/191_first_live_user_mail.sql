-- 191 — "İlk projen yayında 🎉" kullanıcı e-postası için alıcı bilgisi.
-- notifyProjectLive (src/lib/project-live-notification.js) FIRST_LIVE olayında bu fonksiyonla alıcıyı okur
-- ve kullanıcıya kendi dilinde tebrik gönderir. Olay zaten db/153'te kullanıcı başına bir kez talep edilir.
-- Yalnız sunucu; yalnız aktif, doğrulanmış, admin olmayan kullanıcı döner.
-- Geri almak: DROP FUNCTION project_live_recipient(uuid);

CREATE OR REPLACE FUNCTION project_live_recipient(p_deployment_id uuid)
RETURNS TABLE (
    user_id uuid,
    recipient_email text,
    recipient_name text,
    recipient_language text,
    deployment_id uuid,
    project_name text,
    domain text,
    custom_domain text,
    exposure text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN
        RAISE EXCEPTION 'PROJECT_LIVE_NOTIFICATION_SERVER_ONLY';
    END IF;
    RETURN QUERY
    SELECT u.id, u.email::text, u.name::text,
           COALESCE(
               NULLIF(lower(trim(u.preferred_language)), ''),
               CASE WHEN geo_normalize_country_code(COALESCE(u.signup_country_code, u.country)) = 'TR' THEN 'tr' ELSE 'en' END
           ),
           d.id, d.name::text, d.domain::text, d.custom_domain::text, d.exposure::text
    FROM deployments d
    JOIN users u ON u.id = d.user_id
    WHERE d.id = p_deployment_id
      AND u.role = 'user' AND u.status = 'ACTIVE' AND u.email_verified IS TRUE;
END;
$$;
REVOKE ALL ON FUNCTION project_live_recipient(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION project_live_recipient(uuid) TO hosting_app;

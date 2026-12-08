-- 231 — Hata takibi: uyarılar GlitchTip webhook'u yerine API tarafı yoklamayla (polling) gönderilir.
-- Neden: üretimde GlitchTip kapsayıcısı api.deployvera.com'a erişemiyor (webhook hiç gelmiyor); API ise GlitchTip'e genel HTTPS ile erişebiliyor.
-- Her etkin satır için "son uyarı imleci" (last_alert_at) tutulur: ilk görülme zamanı bu imleçten sonra olan çözülmemiş sorunlar yeni sayılır.
-- İmleç boşsa (yeni açılan hizmet) uygulama created_at'i kullanır; böylece eski sorunlar için e-posta gitmez. Mevcut satırların imleci
-- bu migration anında NOW() yapılır (dağıtımdan önceki sorunlar için toplu e-posta gitmesin).
-- Her iki fonksiyon da yalnız kullanıcı bağlamı OLMAYAN (sunucu) oturumdan çalışır (db/229, db/230 ile aynı koruma).
-- Geri almak: DROP FUNCTION error_tracking_alert_candidates(integer), error_tracking_set_alert_cursor(uuid, timestamptz);
--   ALTER TABLE service_error_tracking DROP COLUMN last_alert_at;

ALTER TABLE service_error_tracking ADD COLUMN IF NOT EXISTS last_alert_at timestamptz;
UPDATE service_error_tracking SET last_alert_at = NOW() WHERE last_alert_at IS NULL;

-- Yoklama girdisi: yalnız etkin satırlar; en eski imleç önce (sınırlı tur sayısında bile tüm satırlar sırayla döner).
CREATE OR REPLACE FUNCTION error_tracking_alert_candidates(p_limit integer DEFAULT 200)
RETURNS TABLE (
    service_id uuid, org_slug text, project_slug text, user_id uuid, email text, language text, service_label text,
    last_alert_at timestamptz, created_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT t.service_id, t.org_slug, t.project_slug, s.user_id, u.email::text, u.preferred_language::text, s.label::text,
           t.last_alert_at, t.created_at
    FROM service_error_tracking t
    JOIN services s ON s.id = t.service_id
    JOIN users u ON u.id = s.user_id
    WHERE t.status = 'active'
    ORDER BY COALESCE(t.last_alert_at, t.created_at) ASC, t.service_id
    LIMIT greatest(1, least(COALESCE(p_limit, 200), 500));
END;
$$;

-- İmleç yalnız ileri gider (eşzamanlı iki tur geri almaz).
CREATE OR REPLACE FUNCTION error_tracking_set_alert_cursor(p_service_id uuid, p_cursor timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    UPDATE service_error_tracking
    SET last_alert_at = GREATEST(COALESCE(last_alert_at, p_cursor), p_cursor)
    WHERE service_id = p_service_id;
END;
$$;

REVOKE ALL ON FUNCTION error_tracking_alert_candidates(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_set_alert_cursor(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION error_tracking_alert_candidates(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_set_alert_cursor(uuid, timestamptz) TO hosting_app;

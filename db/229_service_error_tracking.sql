-- 229 — Hata takibi (GlitchTip, arka planda): hizmet başına bir organizasyon/takım/proje eşlemesi.
-- Neden: müşteri GlitchTip'e hiç giriş yapmaz; API bir bot kullanıcıyla GlitchTip'i yönetir. Organizasyon/proje bilgisi
-- HER ZAMAN bu tablodan okunur (istemciden asla alınmaz), böylece kiracılar arası erişim mümkün olmaz.
-- Sunucu tarafı tablo: RLS açık, politika yok, uygulama rolüne doğrudan yetki yok; erişim yalnız SECURITY DEFINER
-- fonksiyonlarıyla ve yalnız kullanıcı bağlamı OLMAYAN (sunucu) oturumdan. Kiracı denetimi (findService, RLS) uygulama katmanındadır.
-- Satır silinince (açıkça ya da hizmet/hesap silinmesiyle CASCADE) GlitchTip organizasyon adı error_tracking_pending_deletes
-- kuyruğuna girer; silme başarılı olunca kuyruktan çıkar, başarısızsa zamanlayıcı yeniden dener.
-- Geri almak: DROP TRIGGER service_error_tracking_queue_delete ON service_error_tracking;
--   DROP FUNCTION error_tracking_get(uuid), error_tracking_create(uuid, text, text, text, text, text), error_tracking_set_status(uuid, text),
--   error_tracking_delete(uuid), error_tracking_lookup_project(text, text), error_tracking_reconcile_candidates(integer),
--   error_tracking_pending_list(integer), error_tracking_pending_done(text), error_tracking_pending_attempt(text),
--   error_tracking_queue_delete(); DROP TABLE service_error_tracking, error_tracking_pending_deletes;

CREATE TABLE IF NOT EXISTS service_error_tracking (
    service_id   uuid PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
    org_slug     text NOT NULL CHECK (org_slug ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
    team_slug    text NOT NULL CHECK (team_slug ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
    project_slug text NOT NULL CHECK (project_slug ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
    project_id   text NOT NULL CHECK (project_id ~ '^[0-9]{1,18}$'),
    key_public   text NOT NULL CHECK (key_public ~ '^[A-Za-z0-9-]{8,64}$'),
    status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    suspended_at timestamptz,
    created_at   timestamptz NOT NULL DEFAULT NOW(),
    updated_at   timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS service_error_tracking_org_uidx ON service_error_tracking (org_slug);
CREATE INDEX IF NOT EXISTS service_error_tracking_suspended_idx ON service_error_tracking (suspended_at) WHERE status = 'suspended';

CREATE TABLE IF NOT EXISTS error_tracking_pending_deletes (
    org_slug  text PRIMARY KEY CHECK (org_slug ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
    queued_at timestamptz NOT NULL DEFAULT NOW(),
    attempts  integer NOT NULL DEFAULT 0
);

ALTER TABLE service_error_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE error_tracking_pending_deletes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE service_error_tracking FROM PUBLIC, hosting_app;
REVOKE ALL ON TABLE error_tracking_pending_deletes FROM PUBLIC, hosting_app;

CREATE OR REPLACE FUNCTION error_tracking_queue_delete()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    INSERT INTO error_tracking_pending_deletes (org_slug) VALUES (OLD.org_slug) ON CONFLICT (org_slug) DO NOTHING;
    RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS service_error_tracking_queue_delete ON service_error_tracking;
CREATE TRIGGER service_error_tracking_queue_delete
    AFTER DELETE ON service_error_tracking
    FOR EACH ROW EXECUTE FUNCTION error_tracking_queue_delete();

CREATE OR REPLACE FUNCTION error_tracking_get(p_service_id uuid)
RETURNS TABLE (service_id uuid, org_slug text, team_slug text, project_slug text, project_id text, key_public text, status text, suspended_at timestamptz, created_at timestamptz, updated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY SELECT t.service_id, t.org_slug, t.team_slug, t.project_slug, t.project_id, t.key_public, t.status, t.suspended_at, t.created_at, t.updated_at
    FROM service_error_tracking t WHERE t.service_id = p_service_id;
END;
$$;

-- Kayıt zaten varsa boş döner (eşzamanlı çift etkinleştirmede kaybeden taraf kendi organizasyonunu siler).
CREATE OR REPLACE FUNCTION error_tracking_create(
    p_service_id uuid, p_org text, p_team text, p_project text, p_project_id text, p_key_public text
) RETURNS TABLE (service_id uuid, org_slug text, team_slug text, project_slug text, project_id text, key_public text, status text, suspended_at timestamptz, created_at timestamptz, updated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY
    INSERT INTO service_error_tracking AS t (service_id, org_slug, team_slug, project_slug, project_id, key_public)
    VALUES (p_service_id, p_org, p_team, p_project, p_project_id, p_key_public)
    ON CONFLICT DO NOTHING
    RETURNING t.service_id, t.org_slug, t.team_slug, t.project_slug, t.project_id, t.key_public, t.status, t.suspended_at, t.created_at, t.updated_at;
END;
$$;

CREATE OR REPLACE FUNCTION error_tracking_set_status(p_service_id uuid, p_status text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    UPDATE service_error_tracking
    SET status = p_status,
        suspended_at = CASE WHEN p_status = 'suspended' THEN COALESCE(suspended_at, NOW()) ELSE NULL END,
        updated_at = NOW()
    WHERE service_id = p_service_id AND status IS DISTINCT FROM p_status;
END;
$$;

-- Satırı siler ve organizasyon adını döndürür (tetikleyici aynı adı silme kuyruğuna alır).
CREATE OR REPLACE FUNCTION error_tracking_delete(p_service_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE removed text;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    DELETE FROM service_error_tracking WHERE service_id = p_service_id RETURNING org_slug INTO removed;
    RETURN removed;
END;
$$;

-- Uyarı webhook'u: GlitchTip'ten gelen organizasyon/proje adından hizmet sahibini bulur (yalnız bu tablodaki eşleşme).
CREATE OR REPLACE FUNCTION error_tracking_lookup_project(p_org text, p_project text)
RETURNS TABLE (service_id uuid, user_id uuid, email text, user_name text, language text, service_label text, status text)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT t.service_id, s.user_id, u.email::text, u.name::text, u.preferred_language::text, s.label::text, t.status
    FROM service_error_tracking t
    JOIN services s ON s.id = t.service_id
    JOIN users u ON u.id = s.user_id
    WHERE (p_org IS NULL OR t.org_slug = p_org)
      AND (p_project IS NULL OR t.project_slug = p_project)
      AND (p_org IS NOT NULL OR p_project IS NOT NULL)
    LIMIT 2;
END;
$$;

-- Uzlaştırma girdisi: yalnız ham sütunlar; uygunluk kararı uygulama kodundaki tek yerde verilir.
CREATE OR REPLACE FUNCTION error_tracking_reconcile_candidates(p_limit integer DEFAULT 100)
RETURNS TABLE (
    service_id uuid, org_slug text, project_slug text, project_id text, key_public text, tracking_status text, suspended_at timestamptz,
    plan_id text, plan_kind text, service_status text, is_trial boolean, is_complimentary_grant boolean,
    unit_price numeric, period_ends_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT t.service_id, t.org_slug, t.project_slug, t.project_id, t.key_public, t.status, t.suspended_at,
           s.plan_id::text, p.kind::text, s.status::text, s.is_trial, s.is_complimentary_grant, s.unit_price, s.period_ends_at
    FROM service_error_tracking t
    JOIN services s ON s.id = t.service_id
    JOIN plans p ON p.id = s.plan_id
    ORDER BY t.updated_at ASC
    LIMIT greatest(1, least(COALESCE(p_limit, 100), 500));
END;
$$;

CREATE OR REPLACE FUNCTION error_tracking_pending_list(p_limit integer DEFAULT 20)
RETURNS TABLE (org_slug text, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    RETURN QUERY SELECT d.org_slug, d.attempts FROM error_tracking_pending_deletes d ORDER BY d.queued_at LIMIT greatest(1, least(COALESCE(p_limit, 20), 100));
END;
$$;

CREATE OR REPLACE FUNCTION error_tracking_pending_done(p_org text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    DELETE FROM error_tracking_pending_deletes WHERE org_slug = p_org;
END;
$$;

CREATE OR REPLACE FUNCTION error_tracking_pending_attempt(p_org text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ERROR_TRACKING_SERVER_ONLY'; END IF;
    INSERT INTO error_tracking_pending_deletes (org_slug, attempts) VALUES (p_org, 1)
    ON CONFLICT (org_slug) DO UPDATE SET attempts = error_tracking_pending_deletes.attempts + 1;
END;
$$;

REVOKE ALL ON FUNCTION error_tracking_get(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_create(uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_set_status(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_delete(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_lookup_project(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_reconcile_candidates(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_pending_list(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_pending_done(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_pending_attempt(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION error_tracking_queue_delete() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION error_tracking_get(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_create(uuid, text, text, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_set_status(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_delete(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_lookup_project(text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_reconcile_candidates(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_pending_list(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_pending_done(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION error_tracking_pending_attempt(text) TO hosting_app;

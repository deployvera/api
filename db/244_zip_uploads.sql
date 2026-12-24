-- 244 — Panelden ZIP yükleyerek proje dağıtma (ZIP_UPLOAD_ENABLED, varsayılan KAPALI).
--
-- Her yükleme güvenle açılıp tek commit'lik bir Git deposuna dönüştürülür (API diski, ZIP_UPLOAD_ROOT);
-- Coolify bu depoyu API'nin /api/zip-source/git/<id> uç noktasından klonlar. Bu tablo yalnız sahiplik ve
-- yaşam döngüsü kaydıdır; dosya içeriği veritabanına girmez.

CREATE TABLE IF NOT EXISTS zip_uploads (
    id             uuid PRIMARY KEY,
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    commit_sha     text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40,64}$'),
    upload_bytes   bigint NOT NULL CHECK (upload_bytes > 0),
    expanded_bytes bigint NOT NULL CHECK (expanded_bytes >= 0),
    stored_bytes   bigint NOT NULL CHECK (stored_bytes >= 0),
    file_count     integer NOT NULL CHECK (file_count > 0),
    -- Bir yükleme tek bir projeye bağlanır; bağlanmamış yüklemeler süresi dolunca silinir.
    deployment_id  uuid REFERENCES deployments(id) ON DELETE SET NULL,
    attached_at    timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS zip_uploads_pending_idx ON zip_uploads (user_id) WHERE attached_at IS NULL;
CREATE INDEX IF NOT EXISTS zip_uploads_deployment_idx ON zip_uploads (deployment_id) WHERE deployment_id IS NOT NULL;

ALTER TABLE zip_uploads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS zip_uploads_self ON zip_uploads;
CREATE POLICY zip_uploads_self ON zip_uploads
    FOR ALL TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON zip_uploads TO hosting_app;

ALTER TABLE deployments DROP CONSTRAINT IF EXISTS deployments_source_provider_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_source_provider_check
    CHECK (source_provider IN ('PUBLIC', 'GITHUB', 'GITLAB', 'GITEA', 'CONNECTOR', 'ZIP'));

-- Aşağıdaki üç işlev yalnız sunucu bağlamı içindir (kullanıcı bağlamı yok): genel disk sınırı ve temizlik.
CREATE OR REPLACE FUNCTION zip_uploads_stored_bytes()
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ZIP_UPLOADS_SERVER_ONLY'; END IF;
    RETURN COALESCE((SELECT sum(stored_bytes) FROM zip_uploads), 0);
END $$;

-- Süresi dolan bağlanmamış yüklemeleri ve projesi silinmiş yüklemeleri siler; silinen kimlikleri döndürür.
CREATE OR REPLACE FUNCTION zip_uploads_expire(p_ttl_hours integer)
RETURNS TABLE (upload_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ZIP_UPLOADS_SERVER_ONLY'; END IF;
    RETURN QUERY
    DELETE FROM zip_uploads z
    WHERE (z.attached_at IS NULL AND z.created_at < now() - make_interval(hours => GREATEST(p_ttl_hours, 1)))
       OR (z.attached_at IS NOT NULL AND z.deployment_id IS NULL)
    RETURNING z.id;
END $$;

-- Disk dizinlerinden hangileri hâlâ kayıtlı? (hesap silinince kaydı giden dizinler süpürülsün diye)
CREATE OR REPLACE FUNCTION zip_uploads_known(p_ids uuid[])
RETURNS TABLE (upload_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ZIP_UPLOADS_SERVER_ONLY'; END IF;
    RETURN QUERY SELECT z.id FROM zip_uploads z WHERE z.id = ANY (p_ids);
END $$;

REVOKE ALL ON FUNCTION zip_uploads_stored_bytes() FROM PUBLIC;
REVOKE ALL ON FUNCTION zip_uploads_expire(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION zip_uploads_known(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zip_uploads_stored_bytes() TO hosting_app;
GRANT EXECUTE ON FUNCTION zip_uploads_expire(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION zip_uploads_known(uuid[]) TO hosting_app;

COMMENT ON TABLE zip_uploads IS 'Panelden yüklenen ZIP kaynakları (sahiplik/yaşam döngüsü); içerik API diskinde tek commit''lik Git deposudur.';

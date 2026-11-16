-- Başarılı derleme imajlarının Trivy güvenlik taraması: yalnızca önem düzeyi
-- sayıları ve düzeltmesi bulunan en önemli bulgular saklanır (ham rapor tutulmaz).
-- Satırları sunucudaki tarama betiği (scripts/ops/image-vuln-ingest.mjs) sahip
-- rolüyle yazar; uygulama rolü yalnız kendi satırlarını okuyabilir.

CREATE TABLE IF NOT EXISTS deployment_image_scans (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id    UUID NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    -- RLS join'siz çalışsın diye kopyalanır; tetikleyici deployments.user_id ile eşitler.
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    image_tag        TEXT NOT NULL,
    commit_sha       TEXT,
    scanner          TEXT NOT NULL DEFAULT 'trivy',
    scanner_version  TEXT,
    scanned_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    critical_count   INTEGER NOT NULL DEFAULT 0 CHECK (critical_count >= 0),
    high_count       INTEGER NOT NULL DEFAULT 0 CHECK (high_count >= 0),
    medium_count     INTEGER NOT NULL DEFAULT 0 CHECK (medium_count >= 0),
    low_count        INTEGER NOT NULL DEFAULT 0 CHECK (low_count >= 0),
    unknown_count    INTEGER NOT NULL DEFAULT 0 CHECK (unknown_count >= 0),
    fixable_count    INTEGER NOT NULL DEFAULT 0 CHECK (fixable_count >= 0),
    -- [{pkg, installed, fixed, cve, severity}], en çok 10
    top_findings     JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(top_findings) = 'array' AND jsonb_array_length(top_findings) <= 10),
    -- Yalnız CVE kimlikleri, en çok 50
    cve_ids          TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(cve_ids) <= 50),
    -- Anonim bilgi tabanı için: dil, framework, paket yöneticisi, Node sürümü, ana bağımlılıklar
    profile          JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(profile) = 'object'),
    CONSTRAINT deployment_image_scans_tag_length CHECK (char_length(image_tag) BETWEEN 1 AND 200),
    UNIQUE (deployment_id, image_tag)
);

CREATE INDEX IF NOT EXISTS deployment_image_scans_deployment_idx
    ON deployment_image_scans (deployment_id, scanned_at DESC);
CREATE INDEX IF NOT EXISTS deployment_image_scans_user_idx ON deployment_image_scans (user_id);

CREATE OR REPLACE FUNCTION deployment_image_scans_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    owner_id uuid;
BEGIN
    SELECT user_id INTO owner_id FROM deployments WHERE id = NEW.deployment_id;
    IF owner_id IS NULL THEN
        RAISE EXCEPTION 'deployment % not found', NEW.deployment_id USING ERRCODE = '23503';
    END IF;
    NEW.user_id := owner_id;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployment_image_scans_owner_guard_trg ON deployment_image_scans;
CREATE TRIGGER deployment_image_scans_owner_guard_trg
    BEFORE INSERT OR UPDATE OF deployment_id ON deployment_image_scans
    FOR EACH ROW EXECUTE FUNCTION deployment_image_scans_owner_guard();

ALTER TABLE deployment_image_scans ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deployment_image_scans_self_select ON deployment_image_scans;
CREATE POLICY deployment_image_scans_self_select ON deployment_image_scans
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

-- Uygulama rolü yazamaz: tarama sonuçları yalnız sunucu betiğinden (sahip rolü) gelir.
GRANT SELECT ON deployment_image_scans TO hosting_app;

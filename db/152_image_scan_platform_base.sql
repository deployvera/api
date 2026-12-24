-- Nixpacks platform tabanı bulguları: müşteri yüzeyinden ayrılır, yönetici için tam saklanır.
-- Mevcut sayı/bulgu sütunları (critical_count, top_findings, cve_ids ...) bundan sonra YALNIZ müşteri
-- bulgularını tutar; platform tabanından gelenler aşağıdaki sütunlardadır (kural: docs/ops/image-vuln-scan.md).
-- Müşteri okuma yolları (image-scan.js, assistant-data.js) sütunları tek tek seçer ve platform_* sütunlarına
-- dokunmaz; yönetici yolu (GET /admin/deployments/:id/security, admin MCP) bunları okur.
-- Eski satırlar (attribution_version NULL) olduğu gibi kalır; imaj yeniden taranınca ayrışır.

ALTER TABLE deployment_image_scans
    ADD COLUMN IF NOT EXISTS base_kind TEXT CHECK (base_kind IS NULL OR base_kind IN ('nixpacks')),
    ADD COLUMN IF NOT EXISTS base_built_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS attribution_version INTEGER,
    ADD COLUMN IF NOT EXISTS attribution_reliable BOOLEAN,
    ADD COLUMN IF NOT EXISTS platform_counts JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(platform_counts) = 'object'),
    ADD COLUMN IF NOT EXISTS platform_fixable_count INTEGER NOT NULL DEFAULT 0 CHECK (platform_fixable_count >= 0),
    ADD COLUMN IF NOT EXISTS platform_top_findings JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(platform_top_findings) = 'array' AND jsonb_array_length(platform_top_findings) <= 10),
    ADD COLUMN IF NOT EXISTS platform_cve_ids TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(platform_cve_ids) <= 50);

CREATE INDEX IF NOT EXISTS deployment_image_scans_base_idx
    ON deployment_image_scans (base_built_at) WHERE base_kind IS NOT NULL;

-- Yönetici notu: en son taramasındaki platform tabanı p_days günden eski olan Nixpacks dağıtımları.
-- Müşteri e-postası dönmez; yalnız dağıtım kimliği, adı, taban tarihi ve platform bulgu sayıları.
CREATE OR REPLACE FUNCTION admin_stale_platform_bases(p_days integer DEFAULT 14)
RETURNS TABLE (
    deployment_id uuid, deployment_name text, base_built_at timestamptz, age_days integer,
    scanned_at timestamptz, platform_counts jsonb, platform_fixable_count integer
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT d.id, d.name, s.base_built_at,
         floor(extract(epoch FROM (now() - s.base_built_at)) / 86400)::integer,
         s.scanned_at, s.platform_counts, s.platform_fixable_count
  FROM (
    SELECT DISTINCT ON (deployment_id) *
    FROM deployment_image_scans ORDER BY deployment_id, scanned_at DESC
  ) s
  JOIN deployments d ON d.id = s.deployment_id
  WHERE s.base_kind = 'nixpacks' AND s.base_built_at IS NOT NULL
    AND s.base_built_at < now() - make_interval(days => GREATEST(p_days, 1))
  ORDER BY s.base_built_at ASC
  LIMIT 200;
$$;

REVOKE ALL ON FUNCTION admin_stale_platform_bases(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_stale_platform_bases(integer) TO hosting_app;

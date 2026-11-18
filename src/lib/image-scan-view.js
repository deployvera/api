// Tarama satırı -> API görünümü. Saf fonksiyonlar (DB yok): müşteri yüzeyi platform bulgularını asla taşımaz.
export const PLATFORM_LAYER_NOTE = "Platform katmanı (derleme tabanı) DeployVera tarafından düzenli güncellenir";

export function scanView(row) {
  if (!row) return null;
  return {
    image_tag: row.image_tag,
    commit: row.commit_sha,
    scanner: row.scanner,
    scanner_version: row.scanner_version,
    scanned_at: row.scanned_at,
    counts: {
      critical: row.critical_count, high: row.high_count, medium: row.medium_count,
      low: row.low_count, unknown: row.unknown_count,
    },
    fixable_count: row.fixable_count,
    top_findings: row.top_findings,
    // Platform tabanı (Nixpacks) bulguları müşteriye gösterilmez: yalnız tarafsız bir satır döner, CVE listesi yok.
    platform_layer: platformLayerView(row),
  };
}

/** Nixpacks tabanlı imaj için tarafsız not; sayı ya da CVE içermez. Diğer imajlarda null. */
export function platformLayerView(row) {
  return row?.base_kind === "nixpacks" ? { managed: true, note: PLATFORM_LAYER_NOTE } : null;
}

/** Yönetici görünümü: müşteriye gösterilmeyen platform tabanı bulguları (tam veri). */
export function platformView(row) {
  if (!row || !row.base_kind) return null;
  return {
    base_kind: row.base_kind,
    base_built_at: row.base_built_at,
    attribution_version: row.attribution_version,
    attribution_reliable: row.attribution_reliable,
    counts: row.platform_counts,
    fixable_count: row.platform_fixable_count,
    top_findings: row.platform_top_findings,
    cve_ids: row.platform_cve_ids,
  };
}


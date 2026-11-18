import { withUser } from "./db-context.js";
import { findDeployment } from "./deployments.js";
import { scanView, platformView } from "./image-scan-view.js";

export { scanView, platformView, platformLayerView, PLATFORM_LAYER_NOTE } from "./image-scan-view.js";

/**
 * Sahibe özel: en son tarama + (varsa) son birkaç taramanın sayıları. Tarama yoksa `latest: null`.
 * `admin: true` yalnız yönetici uçlarından çağrılır ve platform bulgularını `latest.platform` altında ekler.
 */
export async function getDeploymentSecurity(userId, deploymentId, { admin = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) return { found: false };
  // Müşteri yolu platform_* sütunlarını HİÇ seçmez; yönetici yolu ayrı sorguyla okur.
  const rows = await withUser(userId, (tx) => tx`
    SELECT image_tag, commit_sha, scanner, scanner_version, scanned_at,
           critical_count, high_count, medium_count, low_count, unknown_count, fixable_count, top_findings, base_kind
    FROM deployment_image_scans WHERE deployment_id = ${deploymentId}
    ORDER BY scanned_at DESC LIMIT 5`);
  const [latest, ...history] = rows.map(scanView);
  if (admin && latest) {
    const [full] = await withUser(userId, (tx) => tx`
      SELECT base_kind, base_built_at, attribution_version, attribution_reliable, platform_counts,
             platform_fixable_count, platform_top_findings, platform_cve_ids
      FROM deployment_image_scans WHERE deployment_id = ${deploymentId} AND image_tag = ${rows[0].image_tag}`);
    latest.platform = platformView(full);
  }
  return {
    found: true,
    latest: latest ?? null,
    history: history.map(({ commit, scanned_at, counts }) => ({ commit, scanned_at, counts })),
  };
}

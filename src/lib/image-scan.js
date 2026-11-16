import { withUser } from "./db-context.js";
import { findDeployment } from "./deployments.js";


  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) return { found: false };
  const rows = await withUser(userId, (tx) => tx`
    SELECT image_tag, commit_sha, scanner, scanner_version, scanned_at,
    FROM deployment_image_scans WHERE deployment_id = ${deploymentId}
    ORDER BY scanned_at DESC LIMIT 5`);
  const [latest, ...history] = rows.map(scanView);
  return {
    found: true,
    latest: latest ?? null,
    history: history.map(({ commit, scanned_at, counts }) => ({ commit, scanned_at, counts })),
  };
}

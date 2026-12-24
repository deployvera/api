// Müşteri/jeton yanıtlarında dağıtım satırlarından sağlayıcı iç alanları çıkarılır; panel bunları
// kullanmaz. Webhook gizli özeti, Coolify uygulama/anahtar kimlikleri ve sağlayıcı kanca/anahtar
// kimlikleri istemciye asla gitmez.
export const INTERNAL_DEPLOYMENT_FIELDS = [
  "coolify_app_uuid", "coolify_private_key_uuid", "source_webhook_secret_hash",
  "source_webhook_id", "source_deploy_key_id", "engine_workload_id",
];
export function stripInternalDeploymentFields(rows) {
  const strip = (row) => {
    if (!row || typeof row !== "object") return row;
    const copy = { ...row };
    for (const key of INTERNAL_DEPLOYMENT_FIELDS) delete copy[key];
    return copy;
  };
  return Array.isArray(rows) ? rows.map(strip) : strip(rows);
}
/** Jeton yalnız KENDİ dağıtımlarını görür; collaborator'a paylaşılan satırlar elenir. */
export const ownDeploymentsOnly = (rows, userId) => rows.filter((row) => row.user_id === userId);

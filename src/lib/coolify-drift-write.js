import { withUser } from "./db-context.js";

/**
 * Internal `public_domain` farkını yazar: Coolify kazanır. `public_exposed_by` dokunulmaz (elle açılan kayıt NULL
 * kalır = kaynak Coolify); kapatmada üç sütun da temizlenir. Başka uygulamada kullanılan adres (23505) atlanır.
 */
export async function applyPublicDomainChange(userId, deployment, change) {
  if (!change) return false;
  try {
    if (change.set) {
      await withUser(userId, (tx) => tx`
        UPDATE deployments SET public_domain = ${change.set}, public_exposed_at = COALESCE(public_exposed_at, NOW()), updated_at = NOW()
        WHERE id = ${deployment.id}
      `);
    } else {
      await withUser(userId, (tx) => tx`
        UPDATE deployments SET public_domain = NULL, public_exposed_at = NULL, public_exposed_by = NULL, updated_at = NOW()
        WHERE id = ${deployment.id}
      `);
    }
  } catch (error) {
    if (error?.code !== "23505") throw error;
    console.warn(`[deploy] dış ağ adresi eşitlenemedi (${deployment.id}): ${change.set} başka kayıtta kullanılıyor`);
    return false;
  }
  console.log(`[drift] ${deployment.id}: public_domain ${deployment.public_domain ?? "-"} -> ${change.set ?? "-"} (Coolify)`);
  return true;
}

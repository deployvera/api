/**
 * Motordaki yönetilen veritabanını motordaki bir projeye bağlama. Bağ, veritabanına ağ erişimi açar ve bağlantı adresini projeye değişken
 * olarak verir; motor sahipliği denetlemez, bu dosya denetler. Bağ kaydı yalnız motordadır (iş yükünün spec.databases alanı).
 */
import { withUser } from "./db-context.js";
import { engineDatabaseLinks, isEngineDatabase, linkEngineDatabase, unlinkEngineDatabase, validLinkEnv } from "./engine-databases.js";
import { MANAGED_ENGINES } from "./managed-database.js";
import {
  acquireServiceMutationLock, engineAppsOf, findOwn, ManagedDatabaseError, releaseServiceMutationLock,
} from "./managed-databases.js";

/** Veritabanı ile proje aynı sahibin aynı hizmetinde mi: motor bunu denetlemez, bağ ağ erişimi açar. */
async function linkableApp(userId, row, deploymentId) {
  const [found] = await withUser(userId, (tx) => tx`
    SELECT d.id, d.name, d.service_id, d.runtime, d.engine_workload_id,
           s.user_id AS owner_id, (SELECT user_id FROM services WHERE id = ${row.service_id}) AS database_owner_id
    FROM deployments d JOIN services s ON s.id = d.service_id
    WHERE d.id::text = ${String(deploymentId ?? "")}
  `);
  if (!found) throw new ManagedDatabaseError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (!found.owner_id || found.owner_id !== found.database_owner_id) {
    throw new ManagedDatabaseError("DATABASE_LINK_OWNER_MISMATCH", "Veritabanı ile proje aynı hesaba ait olmalı");
  }
  // Coolify'da özel ağ hizmete aittir; ortak yetkisi de hizmet hizmet verilir. Aynı sınır burada da korunur.
  if (found.service_id !== row.service_id) throw new ManagedDatabaseError("DATABASE_LINK_SERVICE_MISMATCH", "Veritabanı ile proje aynı hizmette olmalı");
  return found;
}

async function withLinkLock(userId, id, fn) {
  const row = await findOwn(userId, id);
  if (!isEngineDatabase(row)) throw new ManagedDatabaseError("DATABASE_LINK_ENGINE_ONLY", "Bağlama yalnız yeni altyapıdaki veritabanlarında kullanılır");
  const lock = await acquireServiceMutationLock(row.service_id);
  try { return await fn(await findOwn(userId, id)); }
  catch (error) {
    if (String(error?.code).startsWith("DATABASE_LINK_") && !(error instanceof ManagedDatabaseError)) throw new ManagedDatabaseError(error.code, error.message);
    throw error;
  } finally { await releaseServiceMutationLock(row.service_id, lock); }
}

/** Bağ değişkeni projede aynı adla kayıtlı değişkenin yerine geçer; yeni dağıtım ya da yeniden başlatma ile gelir. */
export const linkManagedDatabase = (userId, id, { deploymentId, env } = {}) => withLinkLock(userId, id, async (row) => {
  if (row.service_status !== "ACTIVE" || row.service_payment_overdue) throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  const variable = env ?? MANAGED_ENGINES[row.engine].variable;
  if (!validLinkEnv(variable)) throw new ManagedDatabaseError("DATABASE_LINK_ENV_INVALID", "Değişken adı geçersiz");
  const app = await linkableApp(userId, row, deploymentId);
  if (app.runtime !== "ENGINE") throw new ManagedDatabaseError("DATABASE_LINK_APP_NOT_ON_ENGINE", "Proje yeni altyapıda çalışmıyor");
  await linkEngineDatabase(app, row, variable);
  return { deploymentId: app.id, name: app.name, env: variable, restartRequired: true };
});

export const unlinkManagedDatabase = (userId, id, deploymentId) => withLinkLock(userId, id, async (row) => {
  const app = await linkableApp(userId, row, deploymentId);
  if (!app.engine_workload_id) throw new ManagedDatabaseError("DATABASE_LINK_NOT_FOUND", "Bu veritabanı bu projeye bağlı değil");
  await unlinkEngineDatabase(app, row);
  return { deploymentId: app.id, restartRequired: true };
});

export async function managedDatabaseLinks(userId, id) {
  const row = await findOwn(userId, id);
  if (!isEngineDatabase(row)) return [];
  return (await engineDatabaseLinks(await engineAppsOf(userId, row.service_id), row)).map(({ app, env }) => ({ deploymentId: app.id, name: app.name, env }));
}

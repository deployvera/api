/** Bu durumlara geçen hesabın hizmetleri de askıya alınır. */
const CASCADE_USER_STATUSES = new Set(["SUSPENDED", "BANNED"]);

/** Hesabın sahibi olduğu ACTIVE hizmetler (paylaşılan hizmetler sahibinde kalır). */
export function listActiveOwnedServices(withUser, userId) {
  return withUser(userId, (tx) => tx`
    SELECT id FROM services WHERE user_id = ${userId} AND status = 'ACTIVE'
  `);
}

/**
 * Askıya alınan ya da engellenen hesabın sahibi olduğu ACTIVE hizmetleri
 * askıya alır; çalışan dağıtımları ve yönetilen veritabanlarını durdurur.
 *
 * Askıdaki hizmet yeni derleme de başlatamaz (bkz. deployments.js derleme
 * kilidi); böylece git push ile gelen otomatik derlemeler de kesilir.
 * Hesap yeniden açılınca hizmetler kendiliğinden açılmaz: ödeme yüzünden
 * askıda olanla ayırt edilemez, yönetici gerekenleri tek tek açar.
 * Durdurma Coolify'a ulaşamazsa durum değişikliği yine kalır.
 *
 * deps: { listServices, setServiceStatus, stopDeployments, stopDatabases, stopAccountDeployments?, sweepAccount?, logger }
 */
export async function suspendServicesForUser(userId, userStatus, deps) {
  if (!CASCADE_USER_STATUSES.has(userStatus)) return [];
  const logger = deps.logger ?? console;
  const services = await deps.listServices(userId);
  const suspended = [];
  for (const { id } of services) {
    try {
      await deps.setServiceStatus(id, "SUSPENDED");
    } catch (error) {
      logger.warn(`[admin] hizmet askıya alınamadı (${id}): ${error?.message ?? error}`);
      continue;
    }
    suspended.push(id);
    const results = await Promise.allSettled([deps.stopDeployments(userId, id), deps.stopDatabases(userId, id)]);
    for (const result of results) {
      if (result.status === "rejected") {
        logger.warn(`[admin] hizmet kaynakları durdurulamadı (${id}): ${result.reason?.message ?? result.reason}`);
      }
    }
  }
  // Paylaşımlı hizmette collaborator projeleri sahip/hesap RLS'iyle görünmez: hesapla ilişkili kalan çalışan
  // dağıtımlar yönetici sorgusuyla bulunup durdurulur. Denetim: suspension/collaborator-projects-not-stopped.
  if (deps.stopAccountDeployments) {
    try {
      await deps.stopAccountDeployments(userId);
    } catch (error) {
      logger.warn(`[admin] hesap dağıtımları durdurulamadı (${userId}): ${error?.message ?? error}`);
    }
  }
  // Kayıtlı duruma güvenmeden Coolify'daki gerçek duruma bakıp kalan çalışan kaynakları (zaten askıdaki hizmetin
  // veritabanı, STOPPED/FAILED görünüp yeniden başlayan konteyner, Compose servisi) durdurur (db/188).
  if (deps.sweepAccount) {
    try {
      const sweep = await deps.sweepAccount(userId);
      if (sweep?.failed?.length) logger.warn(`[admin] askıdaki hesabın ${sweep.failed.length} kaynağı durdurulamadı (${userId})`);
    } catch (error) {
      logger.warn(`[admin] askıdaki hesabın kaynak taraması başarısız (${userId}): ${error?.message ?? error}`);
    }
  }
  return suspended;
}

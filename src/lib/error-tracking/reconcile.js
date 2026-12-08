import { evaluateEligibility } from "./eligibility.js";
import { SUSPENDED_DELETE_AFTER_DAYS } from "./config.js";

/**
 * Zamanlayıcı uzlaştırması (mevcut tick kilidi altında, ~15 dk):
 *  (0) silme kuyruğu (başarısız organizasyon silmeleri yeniden denenir);
 *  (a) TERMINATED hizmet -> organizasyon silinir;
 *  (b) uygun olmayan hale gelen (deneme bitti / ücretsiz plana düştü / askıda) etkin proje -> proje olay kısıtı %100 (eventThrottleRate=100), status='suspended'
 *      (askıdaki projeye ingest reddedilir, veri korunur); yeniden uygun olursa kısıt 0'a çekilir;
 *  (c) 30 gündür suspended kalan organizasyon silinir.
 * Her adım ayrı try/catch: GlitchTip hatası sonraki tick'te yeniden denenir; kullanıcı istekleri bloklanmaz.
 * Durum DB'de ancak GlitchTip çağrısı başarılı olunca değişir (kısıt uygulanmadıysa "askıda" yazılmaz).
 */
export async function reconcileErrorTracking({ client, store, now = () => new Date(), logger = console, limit = 200 }) {
  const stats = { deleted: 0, suspended: 0, resumed: 0, failed: 0 };
  const warn = (what, error) => {
    stats.failed += 1;
    logger.warn?.(`[error-tracking] uzlaştırma: ${what} başarısız (${error?.kind ?? error?.name ?? "error"})`);
  };

  for (const p of await store.pendingList(20)) {
    try { await client.deleteOrganization(p.org_slug); await store.pendingDone(p.org_slug); stats.deleted += 1; }
    catch (error) { await store.pendingAttempt(p.org_slug).catch(() => {}); warn("kuyruktaki silme", error); }
  }

  const setThrottle = (c, rate) => client.setProjectThrottle(c.org_slug, c.project_slug, rate);

  const rows = await store.reconcileCandidates(limit);
  const t = now().getTime();
  for (const c of rows) {
    try {
      if (c.service_status === "TERMINATED") {
        const org = await store.delete(c.service_id);
        if (org) { await client.deleteOrganization(org); await store.pendingDone(org); stats.deleted += 1; }
        continue;
      }
      const { eligible } = evaluateEligibility({ ...c, status: c.service_status }, now());
      if (c.tracking_status === "active" && !eligible) {
        await setThrottle(c, 100);
        await store.setStatus(c.service_id, "suspended");
        stats.suspended += 1;
      } else if (c.tracking_status === "suspended" && eligible) {
        await setThrottle(c, 0);
        await store.setStatus(c.service_id, "active");
        stats.resumed += 1;
      } else if (c.tracking_status === "suspended" && !eligible && c.suspended_at
        && t - new Date(c.suspended_at).getTime() > SUSPENDED_DELETE_AFTER_DAYS * 86_400_000) {
        const org = await store.delete(c.service_id);
        if (org) { await client.deleteOrganization(org); await store.pendingDone(org); stats.deleted += 1; }
      }
    } catch (error) {
      warn("hizmet", error);
    }
  }
  return stats;
}

// Herkese açık paket kataloğu (GET /plans) için kısa ömürlü süreç-içi önbellek.
// Katalog kullanıcıya özgü değildir ve güvenlik/yetki kararında kullanılmaz; sipariş ve faturalama
// findPlan() ile her zaman veritabanını okur. Yönetici fiyat/paket yazıları invalidate() çağırır;
// çok kopyalı çalışmada diğer kopyalar en geç TTL kadar eski veri gösterebilir.
export const PLAN_CATALOG_TTL_MS = 30_000;
const MAX_KEYS = 64;

export function createPlanCatalogCache({ ttlMs = PLAN_CATALOG_TTL_MS, now = Date.now, maxKeys = MAX_KEYS } = {}) {
  const entries = new Map();
  let generation = 0;
  const clone = (rows) => rows.map((row) => ({ ...row }));
  return {
    async get(key, load) {
      const hit = entries.get(key);
      if (hit?.pending) return clone(await hit.pending);
      if (hit && hit.expires > now()) return clone(hit.value);
      if (!hit && entries.size >= maxKeys) entries.delete(entries.keys().next().value);
      const startedAt = generation;
      const entry = { expires: 0, value: null, pending: null };
      entries.set(key, entry);
      entry.pending = Promise.resolve().then(load).then((value) => {
        entry.pending = null;
        // Yükleme sürerken bir yazı olduysa (generation değişti) sonuç saklanmaz.
        if (startedAt === generation && entries.get(key) === entry) {
          entry.value = value;
          entry.expires = now() + ttlMs;
        } else if (entries.get(key) === entry) {
          entries.delete(key);
        }
        return value;
      }, (error) => {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      });
      return clone(await entry.pending);
    },
    invalidate() {
      generation += 1;
      entries.clear();
    },
    size: () => entries.size,
  };
}

export const planCatalogCache = createPlanCatalogCache();
export const invalidatePlanCatalog = () => planCatalogCache.invalidate();

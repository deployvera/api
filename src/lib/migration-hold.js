// Nixpacks→Railpack göç yayınları (scripts/ops/railpack-migrate-app.sh) için "tutma" işareti.
// Betik, tetiklediği yayının deployment_uuid'sini Redis kümesine yazar. Bu yayınlardan BAŞARISIZ olanlar
// Coolify yayın listesinden düşülür: panel "başarısız" göstermez, FAILED durumu ve e-postalar (müşteri/yönetici)
// hiç üretilmez; son başarılı yayın görünür kalır. Başarılı göç yayınları normal kayıt olarak kalır.
export const HOLD_TTL_SECONDS = 6 * 60 * 60;
export const holdKey = (appUuid) => `deploy:railpack-hold:${appUuid}`;

const FAILED = new Set(["failed", "error", "cancelled-by-user", "cancelled"]);

/** Coolify yayın listesi (dizi ya da {deployments:[]}); tutulan ve başarısız olanlar düşülür. Diğer biçimleri aynen döner. */
export function dropHeldFailures(raw, held) {
  if (!held || held.size === 0) return raw;
  const drop = (items) => items.filter((item) => !(held.has(String(item?.deployment_uuid)) && FAILED.has(String(item?.status || "").toLowerCase())));
  if (Array.isArray(raw)) return drop(raw);
  if (Array.isArray(raw?.deployments)) return { ...raw, deployments: drop(raw.deployments) };
  return raw;
}

/** Redis istemcisinden `(appUuid) => Set<deployment_uuid>` arama işlevi; Redis hatasında boş küme (bildirim akışı bozulmaz). */
export function makeHoldLookup(redis) {
  return async (appUuid) => {
    try {
      return new Set(await redis.sMembers(holdKey(appUuid)));
    } catch (error) {
      console.warn(`[migration-hold] okunamadı (${appUuid}): ${error.message}`);
      return new Set();
    }
  };
}

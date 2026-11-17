import { createCloneCache } from "./gitea-clone-cache.js";

// Redis yalnız ilk kullanımda yüklenir: bu modülü içe aktaran birim testleri Redis'e bağlanmaz.
const redis = async () => (await import("../config/redis.js")).default;
const epochKey = (userId) => `gitea:clone:epoch:${userId}`;

/** Süreçler arası iptal işareti; TTL önbellek süresinden uzundur. */
export const cloneCache = createCloneCache({
  epochStore: {
    get: async (userId) => (await redis()).get(epochKey(userId)),
    set: async (userId, at) => (await redis()).set(epochKey(userId), String(at), { EX: 180 }),
  },
});

/** Yetki geri alma olaylarında çağrılır; hata yutulur, iptal akışını asla bozmaz (TTL zaten 60 sn). */
export async function invalidateGiteaCloneAccess(userId) {
  if (!userId) return;
  try { await cloneCache.invalidateUser(String(userId)); }
  catch (error) { console.error("[gitea-clone-cache] önbellek düşürülemedi", error?.message); }
}

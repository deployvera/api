// Klon vekili için 60 sn'lik önbellek: token geçerlilik kararı ve repositoryId -> full_name.
// Yetki geri alma olaylarında (Gitea bağlantısı kesme/yeniden bağlama, ajan kimlik bilgisi iptali,
// parola/MFA/askıya alma) `invalidateUser` önbelleği hemen düşürür. Birden çok API süreci için
// iptal zamanı ortak bir "epoch" deposuna (Redis) yazılır; epoch'tan eski girişler kullanılmaz.

export const CLONE_CACHE_TTL_MS = 60_000;

export function createCloneCache({ ttlMs = CLONE_CACHE_TTL_MS, now = Date.now, epochStore = null, maxEntries = 2000 } = {}) {
  const entries = new Map(); // `${userId}\u0000${key}` -> { value, at, expires }
  const slot = (userId, key) => `${userId}\u0000${key}`;

  async function revokedAt(userId) {
    if (!epochStore) return 0;
    try { return Number(await epochStore.get(userId)) || 0; }
    catch { return Infinity; } // Depo okunamazsa önbelleğe güvenme (güvenli taraf)
  }

  return {
    /** loader çağrısı BAŞLAMADAN önceki an kaydedilir; yarışan bir iptal sonucu yeni girişi de geçersiz kılar. */
    async remember(userId, key, loader, { ttlFor } = {}) {
      const id = slot(userId, key);
      const hit = entries.get(id);
      if (hit && hit.expires > now() && hit.at > await revokedAt(userId)) return hit.value;
      entries.delete(id);
      const startedAt = now();
      const value = await loader();
      const ttl = Math.min(ttlMs, ttlFor ? ttlFor(value) : ttlMs);
      if (ttl > 0) {
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
        entries.set(id, { value, at: startedAt, expires: startedAt + ttl });
      }
      return value;
    },
    async invalidateUser(userId) {
      const prefix = `${userId}\u0000`;
      for (const id of [...entries.keys()]) if (id.startsWith(prefix)) entries.delete(id);
      if (epochStore) {
        try { await epochStore.set(userId, now()); }
        catch (error) { console.error("[gitea-clone-cache] epoch yazılamadı", error?.message); }
      }
    },
    size: () => entries.size,
  };
}

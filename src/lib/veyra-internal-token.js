/**
 * Veyra "ask" için dahili asistan jetonu sağlayıcısı.
 *
 * Kullanıcı başına bir jeton üretilir ve süreç belleğinde önbelleğe alınır: veritabanında
 * yalnız sha256 durur; düz metin YALNIZCA bu bellekte ve Veyra'ya giden başlıkta bulunur,
 * diske/loga/yanıta yazılmaz. Jeton 30 dk yaşar; önbellek, bir turun (≤120 sn + araç
 * çağrıları) ortasında süresi dolmasın diye 20 dk sonra yenilenir (≥10 dk kalan ömür).
 *
 * Anahtar yalnız sunucunun bildiği kullanıcı kimliğidir (req.user.id); istemci değeri girmez.
 */

export const INTERNAL_TOKEN_TTL_MINUTES = 30;
export const INTERNAL_TOKEN_REUSE_MS = 20 * 60_000;
export const INTERNAL_TOKEN_CACHE_LIMIT = 5_000;

export function makeInternalTokenProvider({
  store,
  now = Date.now,
  ttlMinutes = INTERNAL_TOKEN_TTL_MINUTES,
  reuseMs = INTERNAL_TOKEN_REUSE_MS,
  cacheLimit = INTERNAL_TOKEN_CACHE_LIMIT,
}) {
  const cache = new Map(); // userId -> { token, mintedAt }
  const minting = new Map(); // userId -> Promise<string> (aynı kullanıcı için tek üretim)

  function remember(userId, token) {
    if (cache.size >= cacheLimit) {
      const cutoff = now() - reuseMs;
      for (const [key, entry] of cache) if (entry.mintedAt <= cutoff) cache.delete(key);
      if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value);
    }
    cache.set(userId, { token, mintedAt: now() });
  }

  return {
    async get(userId) {
      const key = String(userId);
      const cached = cache.get(key);
      if (cached && now() - cached.mintedAt < reuseMs) return cached.token;
      cache.delete(key);

      const inflight = minting.get(key);
      if (inflight) return inflight;
      const mint = store.createInternal(key, ttlMinutes)
        .then(({ token }) => {
          remember(key, token);
          return token;
        })
        .finally(() => minting.delete(key));
      minting.set(key, mint);
      return mint;
    },
    /** Veyra jetonu reddettiyse önbelleği düşür; sonraki `get` yenisini üretir. */
    forget(userId) {
      cache.delete(String(userId));
    },
    get size() {
      return cache.size;
    },
  };
}

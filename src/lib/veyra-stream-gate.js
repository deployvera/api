import { acquireLock } from "./redis-lock.js";

/**
 * Kullanıcı başına aynı anda en çok 1 açık Veyra akışı.
 *
 * Süreç içi küme aynı kopyadaki yarışları, Redis kilidi (redis-lock.js) kopyalar
 * arası yarışları kapatır; kilit kısa TTL + canlılık sinyali taşır, süreç çökerse
 * kendiliğinden düşer. Redis erişilemezse yalnız süreç içi kümeye düşülür
 * (hız sınırlayıcıdaki yedek kalıbıyla aynı: koruma kalkmaz, kopya başına uygulanır).
 *
 * `acquire` meşgulse null, değilse `release()` taşıyan bir tutamak döner.
 */
export function makeStreamGate({ redis, ttlMs, logger = console, keyPrefix = "veyra:ask-stream:" }) {
  const local = new Set();

  async function remoteLock(id) {
    if (!redis) return { busy: false, lock: null };
    try {
      const lock = await acquireLock(redis, `${keyPrefix}${id}`, { ttlMs });
      return { busy: lock === null, lock };
    } catch (error) {
      logger.warn(`[veyra] akış kilidi Redis yedeğine geçti: ${error?.name ?? "hata"}`);
      return { busy: false, lock: null };
    }
  }

  return {
    async acquire(userId) {
      const id = String(userId);
      if (local.has(id)) return null;
      local.add(id);
      const { busy, lock } = await remoteLock(id);
      if (busy) {
        local.delete(id);
        return null;
      }
      return {
        async release() {
          local.delete(id);
          await lock?.release();
        },
      };
    },
  };
}

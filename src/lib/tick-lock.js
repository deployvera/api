import crypto from "node:crypto";

/*
 * Çok replikalı çalışmada her zamanlayıcı turunu yalnız bir replika yürütsün.
 * `SET NX PX` kilidi bilerek serbest BIRAKILMAZ: süresi (tur aralığından biraz
 * kısa) dolunca bir sonraki tur için yeniden alınabilir hâle gelir; böylece
 * hangi replikanın turu aldığı önemli değil ve saat farkı tolere edilir.
 * Redis erişilemezse eski davranışa (her replika çalışır) dönülür: bu işler
 * idempotent, işin hiç çalışmaması ise daha kötü.
 */
export const TICK_LOCK_TTL_RATIO = 0.9;

export async function acquireTickLock(redis, name, intervalMs, { warn = console.warn } = {}) {
  const ttl = Math.max(1000, Math.floor(intervalMs * TICK_LOCK_TTL_RATIO));
  try {
    const result = await redis.set(`tick-lock:${name}`, crypto.randomUUID(), { NX: true, PX: ttl });
    return result === "OK";
  } catch (error) {
    warn(`[tick-lock] ${name} kilidi alınamadı, kilitsiz devam: ${error.message}`);
    return true;
  }
}

/** Kilit alınırsa işi çalıştırır; alınamazsa sessizce atlar. */
export async function runExclusiveTick(redis, name, intervalMs, work, options) {
  if (!(await acquireTickLock(redis, name, intervalMs, options))) return false;
  await work();
  return true;
}

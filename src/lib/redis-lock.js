import crypto from "node:crypto";

// Yalnızca kilidin sahibiyse süreyi uzat / sil (başkasının kilidine dokunma).
export const RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0`;
export const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

/**
 * Uzun süren bir iş için Redis kilidi. Kısa TTL'li kilit canlılık sinyaliyle
 * (heartbeat) uzatılır: süreç çökerse kilit `ttlMs` içinde kendiliğinden düşer
 * ve iş yeniden başlatılabilir. Kilit alınamazsa `null` döner; Redis hatası
 * çağırana yayılır (iş mükerrer çalışmasın diye "kapalı" kalmak çağıranın kararı).
 */
export async function acquireLock(redis, key, { ttlMs = 120_000, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const token = crypto.randomUUID();
  const result = await redis.set(key, token, { NX: true, PX: ttlMs });
  if (result !== "OK") return null;

  const heartbeat = setTimer(() => {
    redis.eval(RENEW_SCRIPT, { keys: [key], arguments: [token, String(ttlMs)] }).catch(() => {});
  }, Math.max(1000, Math.floor(ttlMs / 3)));
  heartbeat.unref?.();

  return {
    async release() {
      clearTimer(heartbeat);
      await redis.eval(RELEASE_SCRIPT, { keys: [key], arguments: [token] }).catch(() => {});
    },
  };
}

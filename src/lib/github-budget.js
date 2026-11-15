// GitHub'ın kendi sınırına (belirteç başına 5000/saat, anonim 60/saat) çarpmadan
// ÖNCE kendi bütçemizi uygularız: kullanıcı başına saatlik bütçe, anonim çağrılar
// için küçük genel bütçe, arka plan işleri için ayrı pay ve kullanıcı başına
// eşzamanlılık sınırı. Redis yoksa süreç içi sayaca düşer (hata durumunda açık
// ama sınırlı). Bu modül ağ/Redis içe aktarmaz; testlerde doğrudan kurulabilir.
import { AsyncLocalStorage } from "node:async_hooks";

const HOUR_MS = 3_600_000;
const REDIS_TIMEOUT_MS = 300;
const LOCAL_MAX_KEYS = 5000;
const DEFAULT_QUEUE_LIMIT = 100;

const backgroundStore = new AsyncLocalStorage();

/** Verilen işlevi "arka plan" payıyla çalıştırır (ör. commit-durumu yoklaması). */
export const runInBackground = (fn) => backgroundStore.run({ background: true }, fn);
export const isBackground = () => backgroundStore.getStore()?.background === true;

function numberFromEnv(raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Ortam değişkenlerinden güvenli varsayılanlarla yapılandırma okur. */
export function readBudgetConfig(env = process.env) {
  return {
    userPerHour: Math.floor(numberFromEnv(env.GITHUB_USER_HOURLY_BUDGET, 2500, 10, 4500)),
    anonPerHour: Math.floor(numberFromEnv(env.GITHUB_ANON_HOURLY_BUDGET, 40, 1, 55)),
    backgroundShare: numberFromEnv(env.GITHUB_BACKGROUND_SHARE, 0.4, 0.05, 0.9),
    userMaxConcurrent: Math.floor(numberFromEnv(env.GITHUB_USER_MAX_CONCURRENT, 4, 1, 16)),
    repoCacheTtlSeconds: Math.floor(numberFromEnv(env.GITHUB_REPO_CACHE_TTL_SECONDS, 120, 15, 600)),
    publicCacheTtlSeconds: Math.floor(numberFromEnv(env.GITHUB_PUBLIC_CACHE_TTL_SECONDS, 300, 30, 1800)),
  };
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("redis timeout")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Pencereli sayaç bütçesi. `consume(scope, { background })` çağrısı GitHub'a
 * gitmeden önce yapılır; `allowed:false` ise GitHub'a hiç gidilmez.
 */
export function createBudget({ config = readBudgetConfig(), redis = null, now = Date.now } = {}) {
  const local = new Map(); // key -> { window, count }
  const state = { fallbacks: 0 };

  const windowOf = () => Math.floor(now() / HOUR_MS);
  const retryAfterFor = () => Math.max(1, Math.ceil(((windowOf() + 1) * HOUR_MS - now()) / 1000));

  function localAdd(key, delta) {
    const window = windowOf();
    const entry = local.get(key);
    const base = entry && entry.window === window ? entry.count : 0;
    const count = Math.max(0, base + delta);
    if (!entry && local.size >= LOCAL_MAX_KEYS) {
      for (const [k, v] of local) if (v.window !== window) local.delete(k);
      if (local.size >= LOCAL_MAX_KEYS) local.delete(local.keys().next().value);
    }
    local.set(key, { window, count });
    return count;
  }

  async function add(key, delta) {
    if (redis) {
      try {
        return await withTimeout((async () => {
          if (delta > 0) {
            const n = await redis.incr(key);
            if (n === 1) await redis.expire(key, 2 * 3600);
            return n;
          }
          return await redis.decr(key);
        })(), REDIS_TIMEOUT_MS);
      } catch {
        state.fallbacks += 1; // Redis yok/yavaş: süreç içi sayaca düş (açık ama sınırlı).
      }
    }
    return localAdd(key, delta);
  }

  async function consume(scope, { background = false } = {}) {
    const anonymous = scope === "anon";
    const limit = anonymous ? config.anonPerHour : config.userPerHour;
    const backgroundLimit = Math.max(1, Math.floor(limit * config.backgroundShare));
    const window = windowOf();
    const totalKey = `ghbudget:${scope}:${window}`;
    const backgroundKey = `ghbudget:${scope}:${window}:bg`;
    const total = await add(totalKey, 1);
    if (total > limit) return { allowed: false, retryAfterSeconds: retryAfterFor(), refund: async () => {} };
    let backgroundCounted = false;
    if (background) {
      const used = await add(backgroundKey, 1);
      if (used > backgroundLimit) {
        await add(totalKey, -1).catch(() => {}); // reddedilen arka plan işi etkileşimli payı yemesin
        await add(backgroundKey, -1).catch(() => {});
        return { allowed: false, retryAfterSeconds: retryAfterFor(), refund: async () => {} };
      }
      backgroundCounted = true;
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      // 304 yanıtı GitHub kotasından düşmez: bizim bütçemizden de geri veririz.
      refund: async () => {
        if (windowOf() !== window) return;
        await add(totalKey, -1).catch(() => {});
        if (backgroundCounted) await add(backgroundKey, -1).catch(() => {});
      },
    };
  }

  return { consume, config, state, localSize: () => local.size };
}

/** Kapsam (kullanıcı) başına eşzamanlı istek sınırı; fazlası sıraya girer. */
export function createConcurrencyLimiter({ max = 4, maxQueue = DEFAULT_QUEUE_LIMIT } = {}) {
  const scopes = new Map(); // scope -> { active, queue: [] }
  async function acquire(scope) {
    let entry = scopes.get(scope);
    if (!entry) { entry = { active: 0, queue: [] }; scopes.set(scope, entry); }
    if (entry.active >= max) {
      if (entry.queue.length >= maxQueue) return null; // sıra doldu: çağıran reddeder
      await new Promise((resolve) => entry.queue.push(resolve));
    } else {
      entry.active += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = entry.queue.shift();
      if (next) { next(); return; } // yuva doğrudan sıradakine geçer
      entry.active -= 1;
      if (entry.active === 0 && entry.queue.length === 0 && scopes.get(scope) === entry) scopes.delete(scope);
    };
  }
  return { acquire, size: () => scopes.size };
}

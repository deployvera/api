// Ağır yönetici raporları için tek uçuşlu, bayat-iken-yenile önbelleği (süreç içi).
// Kitle raporu veritabanında ~28 sn, büyüme raporu daha uzun sürüyordu ve panel ikisini 30 sn'de bir
// yeniden istiyordu: sorgular üst üste biniyor, panel yavaş bağlantıda hiç yüklenmiyordu (2026-11-23).
// - Taze kayıt (ttl içinde): hemen döner.
// - Bayat kayıt (ttl..stale): hemen bayat değer döner, arka planda tek bir yenileme başlar.
// - Kayıt yok ya da çok eski: tek bir hesaplama yapılır; aynı anda gelen istekler onu bekler.
// - Bayat kaydın yenilemesi hata verirse: bayat değer dönmeye devam eder, yeni deneme ttl sonra yapılır.
// - `persist` verilirse (report-cache-store.js) hesaplanan değer ayrıca kalıcı depoya yazılır ve bellekte kayıt
//   yokken (yeniden başlatma/dağıtım sonrası) önce oradan okunur; depo arızası önbelleği etkilemez.
// Değerler yalnız yönetici uçlarından okunur (route admin yetkisini zaten doğrular).
const HYDRATE_TIMEOUT_MS = 750;

export function createReportCache({ ttlMs = 5 * 60_000, staleMs = 60 * 60_000, maxEntries = 50, now = () => Date.now(), logger = console, persist = null, hydrateTimeoutMs = HYDRATE_TIMEOUT_MS } = {}) {
  const entries = new Map();
  const hydrating = new Map();

  /** Kalıcı depo yanıt vermezse (Redis yeniden bağlanıyor) istek asılı kalmaz: süre dolunca kayıt yok sayılır. */
  function readPersisted(key) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), hydrateTimeoutMs); timer.unref?.(); });
    return Promise.race([Promise.resolve().then(() => persist.read(key)), timeout]).finally(() => clearTimeout(timer));
  }

  /** Bellekte değer yokken kalıcı kaydı (bayatlık sınırı içindeyse) belleğe alır; anahtar başına tek okuma. */
  function hydrate(key) {
    if (!persist || "value" in (entries.get(key) ?? {})) return null;
    if (!hydrating.has(key)) {
      hydrating.set(key, (async () => {
        try {
          const stored = await readPersisted(key);
          const current = entries.get(key) ?? {};
          if (stored && now() - stored.at < staleMs && !("value" in current)) entries.set(key, { ...current, value: stored.value, at: stored.at });
        } catch (error) {
          logger.warn(`[report-cache] ${key} kalıcı kaydı okunamadı: ${error.message}`);
        } finally {
          hydrating.delete(key);
        }
      })());
    }
    return hydrating.get(key);
  }

  function start(key, load) {
    const entry = entries.get(key) ?? {};
    if (entry.inflight) return entry.inflight;
    const inflight = (async () => {
      try {
        const value = await load();
        const at = now();
        entries.set(key, { value, at });
        if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
        if (persist) void Promise.resolve().then(() => persist.write(key, { at, value })).catch((error) => logger.warn(`[report-cache] ${key} kalıcı kaydı yazılamadı: ${error.message}`));
        return value;
      } catch (error) {
        const current = entries.get(key);
        if (current) { delete current.inflight; current.failedAt = now(); }
        throw error;
      }
    })();
    entries.set(key, { ...entry, inflight });
    return inflight;
  }

  return {
    /** @returns {Promise<{value:any, generatedAt:number, cached:boolean, refreshing:boolean}>} refreshing: bayat değer döndü, yenisi arka planda hesaplanıyor. */
    async get(key, load, { fresh = false } = {}) {
      if (!fresh) await hydrate(key);
      const entry = entries.get(key);
      const age = Number.isFinite(entry?.at) ? now() - entry.at : Infinity;
      if (!fresh && entry && "value" in entry && age < ttlMs) return { value: entry.value, generatedAt: entry.at, cached: true, refreshing: false };
      if (!fresh && entry && "value" in entry && age < staleMs) {
        // Yenileme az önce hata verdiyse ttl dolana dek yeniden denenmez: her istek ağır sorguyu baştan başlatmasın.
        const backingOff = Number.isFinite(entry.failedAt) && now() - entry.failedAt < ttlMs;
        if (!backingOff) start(key, load).catch((error) => logger.warn(`[report-cache] ${key} yenilenemedi: ${error.message}`));
        return { value: entry.value, generatedAt: entry.at, cached: true, refreshing: !backingOff };
      }
      const value = await start(key, load);
      return { value, generatedAt: entries.get(key)?.at ?? now(), cached: false, refreshing: false };
    },
    clear() { entries.clear(); },
    size() { return entries.size; },
  };
}

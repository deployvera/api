// Ağır yönetici raporları için tek uçuşlu, bayat-iken-yenile önbelleği (süreç içi).
// Kitle raporu veritabanında ~28 sn, büyüme raporu daha uzun sürüyordu ve panel ikisini 30 sn'de bir
// yeniden istiyordu: sorgular üst üste biniyor, panel yavaş bağlantıda hiç yüklenmiyordu (2026-11-23).
// - Taze kayıt (ttl içinde): hemen döner.
// - Bayat kayıt (ttl..stale): hemen bayat değer döner, arka planda tek bir yenileme başlar.
// - Kayıt yok ya da çok eski: tek bir hesaplama yapılır; aynı anda gelen istekler onu bekler.
// - Bayat kaydın yenilemesi hata verirse: bayat değer dönmeye devam eder, yeni deneme ttl sonra yapılır.
// Değerler yalnız yönetici uçlarından okunur (route admin yetkisini zaten doğrular).
  const entries = new Map();

  function start(key, load) {
    const entry = entries.get(key) ?? {};
    if (entry.inflight) return entry.inflight;
    const inflight = (async () => {
      try {
        const value = await load();
        if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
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

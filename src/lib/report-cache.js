// Ağır yönetici raporları için tek uçuşlu, bayat-iken-yenile önbelleği (süreç içi).
// Kitle raporu veritabanında ~28 sn, büyüme raporu daha uzun sürüyordu ve panel ikisini 30 sn'de bir
// yeniden istiyordu: sorgular üst üste biniyor, panel yavaş bağlantıda hiç yüklenmiyordu (2026-11-23).
// - Taze kayıt (ttl içinde): hemen döner.
// - Bayat kayıt (ttl..stale): hemen bayat değer döner, arka planda tek bir yenileme başlar.
// - Kayıt yok ya da çok eski: tek bir hesaplama yapılır; aynı anda gelen istekler onu bekler.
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
        throw error;
      }
    })();
    entries.set(key, { ...entry, inflight });
    return inflight;
  }

  return {
    async get(key, load, { fresh = false } = {}) {
      const entry = entries.get(key);
      const age = Number.isFinite(entry?.at) ? now() - entry.at : Infinity;
      if (!fresh && entry && "value" in entry && age < staleMs) {
      }
      const value = await start(key, load);
    },
    clear() { entries.clear(); },
    size() { return entries.size; },
  };
}

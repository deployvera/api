/**
 * Durum eşitlemesi (sync/monitor) çoğu zaman aynı durumu yeniden yazar. Böyle
 * bir yazma satırı kilitler, WAL üretir ve yalnızca `updated_at`'i oynatır.
 * Aşağıdaki koşulların HEPSİ sağlanıyorsa UPDATE'in hiçbir yan etkisi yoktur:
 * durum ve hata aynı, yayın tarihi verilmemiş ve temizlenecek bir
 * `latest_build` yok.
 */
export function isNoopStatusChange(before, status, extra, { transitional }) {
  if (!before) return false;
  if (before.status !== status) return false;
  if ((before.last_error ?? null) !== (extra.lastError ?? null)) return false;
  if (extra.deployedAt != null) return false;
  const clearsBuild = transitional.has(status) && extra.preserveAttempt !== true;
  return !(clearsBuild && before.latest_build != null);
}

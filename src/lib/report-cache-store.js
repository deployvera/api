// Rapor önbelleğinin kalıcı katmanı (Redis). Süreç içi önbellek her dağıtımda boşaldığı için dağıtımdan sonraki
// ilk açılış ~30 sn'lik sorguyu bekliyordu (2026-11-29); kayıt burada saklanınca yeni süreç onu okuyup anında
// döner ve yenisini arka planda hesaplar.
// Raporlar yönetici verisi içerir (IP, e-posta); Redis'e yalnız şifreli yazılır (`seal`/`open` = config/crypto.js
// encrypt/decrypt, AES-256-GCM; bağlam = Redis anahtarı, yani kayıt başka anahtara taşınınca açılmaz) ve süreli
// tutulur. Okuma/yazma hatası hiçbir zaman isteği bozmaz: depo yokmuş gibi davranılır.
export const REPORT_CACHE_MAX_BYTES = 2 * 1024 * 1024;
/** Rapor biçimi (alan adları) değişince artırılır: yeni süreç eski biçimli kaydı okumaz. */
export const REPORT_CACHE_KEY_VERSION = "v1";
/** config/crypto.js çıktısının öneki. `decrypt` önek taşımayan değeri (eski düz metin) aynen döndürür; burada kabul edilmez. */
const SEALED_PREFIX = "v1:";

/**
 * @param {{
 *   redis: { get(key: string): Promise<string|null>, set(key: string, value: string, options: { EX: number }): Promise<unknown> },
 *   seal: (plain: string, context: string) => string|null,
 *   open: (sealed: string, context: string) => string|null,
 *   ttlSeconds: number,
 *   prefix?: string,
 *   allow?: (key: string) => boolean,
 *   logger?: { warn(message: string): void },
 * }} deps `allow`: yalnız bu anahtarlar saklanır/okunur (sınırsız anahtar çeşidi Redis'te birikmesin).
 */
export function createReportCacheStore({ redis, seal, open, ttlSeconds, prefix = `report-cache:${REPORT_CACHE_KEY_VERSION}:`, allow = () => true, logger = console }) {
  const redisKey = (key) => `${prefix}${key}`;

  return {
    /** @returns {Promise<{ at: number, value: unknown }|null>} */
    async read(key) {
      if (!allow(key)) return null;
      try {
        const sealed = await redis.get(redisKey(key));
        // Şifresiz (kimliği doğrulanmamış) değer asla kabul edilmez: Redis'e yazabilen biri yöneticiye sahte rapor sunamasın.
        if (typeof sealed !== "string" || !sealed.startsWith(SEALED_PREFIX)) return null;
        const entry = JSON.parse(open(sealed, redisKey(key)));
        return Number.isFinite(entry?.at) && "value" in entry ? { at: entry.at, value: entry.value } : null;
      } catch (error) {
        logger.warn(`[report-cache] ${key} kalıcı kaydı okunamadı: ${error.message}`);
        return null;
      }
    },

    async write(key, { at, value }) {
      if (!allow(key)) return;
      try {
        const plain = JSON.stringify({ at, value });
        if (Buffer.byteLength(plain) > REPORT_CACHE_MAX_BYTES) return;
        await redis.set(redisKey(key), seal(plain, redisKey(key)), { EX: ttlSeconds });
      } catch (error) {
        logger.warn(`[report-cache] ${key} kalıcı kaydı yazılamadı: ${error.message}`);
      }
    },
  };
}

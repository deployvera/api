// Ağır yönetici raporlarını süreç açılışında önceden hesaplar.
// Rapor önbelleği süreç içi (report-cache.js): her dağıtımda boşalıyor ve dağıtımdan sonraki ilk açılış
// veritabanı sorgusunun tamamını (~30 sn) bekliyordu (2026-11-28).
// Rapor fonksiyonları etkin bir yönetici kimliği ister; raporu en son isteyen yöneticinin kimliği Redis'te
// tutulur ve açılışta onunla ısıtılır. (Rapor içeriği ayrıca report-cache-store.js ile şifreli saklanır; ısıtma
// o kaydı bulursa sorgu çalıştırmaz ya da bayatsa arka planda yeniler.) Kimlik artık etkin
// yönetici değilse SQL fonksiyonu reddeder; burada yalnız uyarı yazılır.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const LAST_REPORT_ADMIN_KEY = "admin-report:last-admin";
const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
const REMEMBER_REWRITE_MS = 24 * 60 * 60 * 1000;

/**
 * @param {{
 *   store: { get(key: string): Promise<string|null>, set(key: string, value: string, options: { EX: number }): Promise<unknown> },
 *   cache: { get(key: string, load: () => Promise<unknown>): Promise<unknown> },
 *   reports: Array<{ key: string, load: (adminId: string) => Promise<unknown> }>,
 *   logger?: { warn(message: string): void },
 *   now?: () => number,
 * }} deps
 */
export function createReportWarmup({ store, cache, reports, logger = console, now = () => Date.now() }) {
  let remembered = { adminId: null, at: -Infinity };

  return {
    /** Raporu isteyen yöneticiyi kaydeder; hata istek akışını bozmaz. */
    async remember(adminId) {
      if (!UUID.test(String(adminId ?? ""))) return;
      if (remembered.adminId === adminId && now() - remembered.at < REMEMBER_REWRITE_MS) return;
      try {
        await store.set(LAST_REPORT_ADMIN_KEY, adminId, { EX: REMEMBER_SECONDS });
        remembered = { adminId, at: now() };
      } catch (error) {
        logger.warn(`[report-warmup] yönetici kimliği kaydedilemedi: ${error.message}`);
      }
    },

    /** Raporları sırayla (veritabanına üst üste binmeden) hesaplar; ısıtılan anahtarları döner. */
    async warm() {
      let adminId;
      try {
        adminId = await store.get(LAST_REPORT_ADMIN_KEY);
      } catch (error) {
        logger.warn(`[report-warmup] yönetici kimliği okunamadı: ${error.message}`);
        return [];
      }
      if (!UUID.test(String(adminId ?? ""))) return [];

      const warmed = [];
      for (const { key, load } of reports) {
        try {
          await cache.get(key, () => load(adminId));
          warmed.push(key);
        } catch (error) {
          logger.warn(`[report-warmup] ${key} ısıtılamadı: ${error.message}`);
        }
      }
      return warmed;
    },
  };
}

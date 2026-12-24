// Deneme ve ücretsiz hesaplar için push kaynaklı derlemelerin 24 saatlik tavanı.
// Karar mantığı saf tutulur; veritabanı/Redis/e-posta erişimi çağıran tarafından enjekte edilir.

export const DEFAULT_PUSH_BUILD_DAILY_CAP = 100;
/** deployment_events.action değeri (migration 203). Sayıma girmez: sayım yalnız action='DEPLOY' satırlarını sayar. */
export const PUSH_RATE_LIMITED_ACTION = "PUSH_RATE_LIMITED";
/** Aynı dağıtım için sınır olayı en fazla bu aralıkta bir yazılır (geçmişi bot push'larıyla doldurmamak için). */
export const PUSH_RATE_LIMITED_EVENT_INTERVAL_S = 3600;
/** Yöneticiye hesap başına en fazla bu aralıkta bir bildirim gider. */
export const PUSH_RATE_LIMITED_ADMIN_ALERT_TTL_S = 24 * 3600;

/**
 * PUSH_BUILD_DAILY_CAP ortam değişkenini güvenli çözer.
 * Eksik/geçersiz -> 100; 0 veya negatif -> tavan kapalı (null).
 */
export function parsePushBuildCap(raw) {
  if (raw === undefined || raw === null) return DEFAULT_PUSH_BUILD_DAILY_CAP;
  const text = String(raw).trim();
  if (!/^[+-]?\d+$/.test(text)) return DEFAULT_PUSH_BUILD_DAILY_CAP;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return DEFAULT_PUSH_BUILD_DAILY_CAP;
  return value <= 0 ? null : value;
}

export function pushRateLimitedNote(cap) {
  return `Daily automatic-deploy limit for trial/free accounts reached (${cap}); this push was not built. Manual deploy still works; the limit resets within 24 hours. / Deneme ve ücretsiz hesaplar için günlük otomatik dağıtım sınırına (${cap}) ulaşıldı; bu push derlenmedi. Elle dağıtım kullanılabilir; sınır 24 saat içinde sıfırlanır.`;
}

/**
 * @param {object} args
 * @param {() => Promise<{capped:boolean, pushCount:number, recentlyLimited:boolean, customerEmail?:string}>} args.loadState tek sorgu
 * @param {(detail:string) => Promise<unknown>} args.recordLimitedEvent sınır olayını yazar
 * @param {(info:object) => Promise<unknown>} [args.notifyAdmin] yönetici bildirimi (kendi tekilleştirmesini yapar)
 * @returns {Promise<{allowed:boolean, reason:string}>} Hata durumunda her zaman allowed:true (fail open).
 */
export async function checkPushBuildCap({ cap, loadState, recordLimitedEvent, notifyAdmin, logger = console }) {
  if (cap === null || cap === undefined) return { allowed: true, reason: "disabled" };
  let state;
  try {
    state = await loadState();
  } catch (error) {
    logger.warn(`[push-cap] sayım okunamadı, derleme serbest bırakıldı: ${error?.message}`);
    return { allowed: true, reason: "count-failed" };
  }
  if (!state?.capped) return { allowed: true, reason: "not-capped" };
  const pushCount = Number(state.pushCount) || 0;
  if (pushCount < cap) return { allowed: true, reason: "under-cap" };

  if (!state.recentlyLimited) {
    try {
      await recordLimitedEvent(pushRateLimitedNote(cap));
    } catch (error) {
      logger.warn(`[push-cap] sınır olayı yazılamadı: ${error?.message}`);
    }
  }
  if (notifyAdmin) {
    try {
      await notifyAdmin({ cap, pushCount, customerEmail: state.customerEmail });
    } catch (error) {
      logger.warn(`[push-cap] yönetici bildirimi gönderilemedi: ${error?.message}`);
    }
  }
  return { allowed: false, reason: "over-cap" };
}

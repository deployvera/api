/**
 * Yönetici "API hata kodu oluştu" e-postası tekilleştirme: aynı hata kodu aynı
 * hizmet için 15 dakikada en çok bir kez gönderilir. Sağlayıcı geneli arızalar
 * (Coolify yavaşlığı) tüm hizmetleri etkilediği için yalnız kod başına tek anahtar
 * kullanır; aksi hâlde her müşteri sayfası ayrı e-posta üretiyordu.
 */
export const ALERT_DEDUPE_SECONDS = 15 * 60;
const PLATFORM_WIDE_CODES = new Set([
  "DEPLOY_ENGINE_UNAVAILABLE", "COOLIFY_UNAVAILABLE", "DATABASE_BACKEND_UNAVAILABLE",
  // İzleme verisi (Sentinel örnekleri) tektir: arızası her dağıtım sayfası için ayrı e-posta üretmemeli.
  "RESOURCE_MONITOR_UNAVAILABLE",
  // Dış yedek deposu platform genelinde tek ayardır.
  "DATABASE_BACKUP_OFFSITE_NOT_CONFIGURED",
]);
const DAY_SECONDS = 24 * 60 * 60;
// Koda özgü daha uzun pencere (sn). Örnekleyici (10 dk'lık systemd zamanlayıcısı) durursa tüm paneller aynı anda etkilenir; tek kök neden 6 saatte bir bildirilir.
const WINDOW_SECONDS_BY_CODE = new Map([
  ["RESOURCE_MONITOR_UNAVAILABLE", 6 * 60 * 60],
  // Yedek sorunları saatlik turda yeniden görülür; aynı sorun için günde tek e-posta (docs/ops/DATABASE_BACKUPS.md).
  ["DATABASE_BACKUP_SETUP_FAILED", DAY_SECONDS],
  ["DATABASE_BACKUP_FAILING", DAY_SECONDS],
  ["DATABASE_BACKUP_STALE", DAY_SECONDS],
  ["DATABASE_BACKUP_OFFSITE_FAILED", DAY_SECONDS],
  ["DATABASE_BACKUP_OFFSITE_NOT_CONFIGURED", DAY_SECONDS],
]);
export const alertWindowSeconds = (code) => WINDOW_SECONDS_BY_CODE.get(code) ?? ALERT_DEDUPE_SECONDS;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Hizmet kimliği istek gövdesi/yolundan gelebilir (istemci kontrollü). Yalnız UUID kabul edilir;
 * aksi hâlde her istekte farklı bir dize ile dedupe anahtarı çoğaltılıp e-posta üretilemez.
 */
export const normalizeAlertServiceId = (serviceId) => (UUID_RE.test(String(serviceId ?? "")) ? String(serviceId).toLowerCase() : "-");

export const alertDedupeKey = (code, serviceId) =>
  `admin-alert:${code}:${PLATFORM_WIDE_CODES.has(code) ? "*" : normalizeAlertServiceId(serviceId)}`;

/** Kod ne olursa olsun saatte en çok bu kadar yönetici hata e-postası (toplu üst sınır). */
export const ALERT_GLOBAL_MAX_PER_HOUR = 20;
const GLOBAL_WINDOW_SECONDS = 3600;
const globalLocal = { windowStart: 0, count: 0 };

function localGlobalCap(now) {
  const at = now();
  if (at - globalLocal.windowStart >= GLOBAL_WINDOW_SECONDS * 1000) { globalLocal.windowStart = at; globalLocal.count = 0; }
  globalLocal.count += 1;
  return globalLocal.count <= ALERT_GLOBAL_MAX_PER_HOUR;
}

async function withinGlobalCap(redis, now) {
  try {
    const count = await redis.incr("admin-alert:global");
    if (count === 1) await redis.expire("admin-alert:global", GLOBAL_WINDOW_SECONDS);
    return count <= ALERT_GLOBAL_MAX_PER_HOUR;
  } catch {
    return localGlobalCap(now);
  }
}

/** Yalnız testler için: süreç içi toplu sayaç ve tekilleştirme belleğini sıfırlar. */
export function resetAdminAlertStateForTests() {
  globalLocal.windowStart = 0; globalLocal.count = 0; local.clear();
}

const local = new Map();

/**
 * true: gönder (ilk görülme); false: pencere içinde zaten gönderildi.
 * Redis kullanılamazsa süreç içi Map'e düşer (yine de e-posta fırtınasını keser).
 */
export async function shouldSendAdminAlert(redis, code, serviceId, { now = Date.now } = {}) {
  const key = alertDedupeKey(code, serviceId);
  const windowSeconds = alertWindowSeconds(code);
  try {
    const result = await redis.set(key, "1", { NX: true, EX: windowSeconds });
    if (result !== "OK") return false;
    // Pencere içinde ilk görülme: toplu saatlik üst sınırı da aşmıyorsa gönder.
    return await withinGlobalCap(redis, now);
  } catch {
    const at = now();
    const last = local.get(key);
    if (last !== undefined && at - last < windowSeconds * 1000) return false;
    local.set(key, at);
    if (!localGlobalCap(now)) return false;
    if (local.size > 500) for (const [k, v] of local) if (at - v >= 6 * 60 * 60 * 1000) local.delete(k);
    return true;
  }
}

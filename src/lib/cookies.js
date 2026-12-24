/**
 * Refresh token çerezi.
 *
 * Neden çerez, neden gövde değil: jeton `HttpOnly` çerezde durursa sayfadaki
 * JavaScript ona hiç erişemez, yani bir XSS açığı oturumu kalıcı olarak
 * çalamaz. Yanıt gövdesinde dönseydi paneli yazan taraf onu bir yere
 * (localStorage/çerez) koymak zorunda kalır ve bu koruma kaybolurdu.
 *
 * Erişim jetonu ise gövdede dönmeye devam ediyor: kısa ömürlü ve panelde
 * yalnızca bellekte tutuluyor.
 *
 * "Beni hatırla" doğrudan buraya bağlı:
 *   * işaretli   → Max-Age'li kalıcı çerez, tarayıcı kapansa da kalır
 *   * işaretsiz  → oturum çerezi (Max-Age yok), tarayıcı kapanınca silinir
 */

// Eski ad. Yalnız Secure olmayan kurulumlarda (dev, COOKIE_SECURE=false) aktif
// ad olarak kalır; Secure kurulumlarda geçiş için okunur ve silinir.
export const LEGACY_REFRESH_COOKIE = "deployvera_refresh";
// `__Host-` öneki: tarayıcı çerezi yalnız Secure + Path=/ + Domain'siz kabul eder.
// Müşteri uygulamaları (*.apps.deployvera.com) üst alana `Domain=.deployvera.com`
// ile çerez atabilir ("cookie tossing") ama `__Host-` adlı çerezi atamaz.
export const HOST_REFRESH_COOKIE = "__Host-deployvera_refresh";
// Geriye dönük uyumluluk: eski içe aktarmalar bu adı kullanıyordu.
export const REFRESH_COOKIE = LEGACY_REFRESH_COOKIE;

/**
 * Çerez yalnızca API yollarına gider; sayfa isteklerinde ağda dolaşmasın.
 * Çıkışın da aynı yolu temizleyebilmesi için `/api` (uç noktaya özel değil).
 */
// Reverse proxy API'yi bir yol öneki altında yayınlıyorsa tarayıcının
// gördüğü yol backend'in gördüğü `/api` yolundan farklı olabilir. Örneğin
// production paneli API'ye `deployvera.com/backend/api` üzerinden giderken
// Coolify `/backend` önekini içeriye ulaşmadan kaldırır. Çerez yolu sabit
// `/api` olursa tarayıcı refresh çerezini hiçbir `/backend/api` isteğine
// göndermez ve kullanıcı sayfa yenileyince oturumunu kaybeder.
const COOKIE_PATH = process.env.COOKIE_PATH || "/api";

// ESKİ üretim ayarı `.deployvera.com` idi. Bu kapsam, müşteri tarafından
// çalıştırılan `*.apps.deployvera.com` uygulamalarına da HttpOnly refresh
// çerezini gönderir. Aktif çerez artık her zaman host-only; bu değer yalnız
// eski geniş kapsamlı çerezi kullanıcı tarayıcısından silmek için okunur.
const LEGACY_COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || null;

const isProduction = () => process.env.NODE_ENV === "production";

/**
 * Üretimde güvenli varsayılan `true`. Yalnız HTTPS'i henüz olmayan,
 * özel ağdaki bir staging kurulumu açıkça `COOKIE_SECURE=false` diyebilir;
 * aksi hâlde tarayıcı HTTP yanıtındaki Secure çerezi sessizce yok sayar.
 * Dış erişim HTTPS'e geçtiği anda bu istisna kaldırılmalıdır.
 */
// `COOKIE_SECURE=auto` (Örnek Workspace): aynı API hem https://panel.ea.acme.example hem iç http adresinden
// çağrılır; Secure bayrağı isteğin kendi şemasına göre konur (güvenilir proxy X-Forwarded-Proto'su, req.secure).
const secureFor = (req) => {
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  if (process.env.COOKIE_SECURE === "auto") return Boolean(req?.secure);
  return isProduction();
};
const useSecureCookie = (res) => secureFor(res?.req);

/** Aktif ad: Secure ise `__Host-` önekli, değilse eski ad (tarayıcı Secure'suz `__Host-` çerezini reddeder). */
export const refreshCookieName = (secure) => (secure ? HOST_REFRESH_COOKIE : LEGACY_REFRESH_COOKIE);

const baseOptions = (res) => ({
  httpOnly: true,
  path: COOKIE_PATH,
  // Geliştirmede http://localhost üzerinden çalışıyoruz; Secure çerez
  // gönderilmezdi. Üretimde her zaman açık.
  secure: useSecureCookie(res),
  // Panel ve API aynı site altındadır; host-only çerez API isteklerinde
  // çalışır ve müşteri uygulamalarına gönderilmez.
  sameSite: process.env.COOKIE_SAMESITE || "lax",
});

function clearLegacyDomainCookie(res) {
  if (!LEGACY_COOKIE_DOMAIN) return;
  res.clearCookie(LEGACY_REFRESH_COOKIE, {
    ...baseOptions(res),
    domain: LEGACY_COOKIE_DOMAIN,
  });
}

/** Eski adlı çerezi siler: host-only (Path=COOKIE_PATH) ve varsa eski geniş alan sürümü. */
function clearLegacyCookies(res) {
  res.clearCookie(LEGACY_REFRESH_COOKIE, baseOptions(res));
  clearLegacyDomainCookie(res);
}

/** Aynı ada ait tüm değerler (çerez başlığında tekrar edebilir). */
function readCookieValues(req, name) {
  const header = req.headers.cookie;
  if (!header) return [];
  const values = [];
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      values.push(decodeURIComponent(part.slice(index + 1).trim()));
    } catch {
      values.push(null); // bozuk değer sayılır, yine de "tekrar" olarak görünür
    }
  }
  return values;
}

/** Basit çerez okuyucu — tek bir değer için ayrı bağımlılık gereksiz. */
export function readCookie(req, name) {
  return readCookieValues(req, name)[0] ?? null;
}

// Eski adlı çerezin kabul penceresi. Yalnız bu zamandan ÖNCE açılmış oturumlar
// eski adla kabul edilir: aksi hâlde bir müşteri uygulaması kendi taze refresh
// jetonunu `deployvera_refresh` olarak atıp çerezsiz kurbanı kendi hesabına
// sokabilirdi (login CSRF). Varsayılan: bu PR'ın birleştiği günün gece yarısı
// (UTC); deploy anına çekmek için LEGACY_REFRESH_COOKIE_CUTOFF verilir.
const DEFAULT_LEGACY_CUTOFF = "2026-12-21T00:00:00Z";

export function legacyCutoffMs() {
  const parsed = Date.parse(process.env.LEGACY_REFRESH_COOKIE_CUTOFF || DEFAULT_LEGACY_CUTOFF);
  return Number.isFinite(parsed) ? parsed : Date.parse(DEFAULT_LEGACY_CUTOFF);
}

/**
 * Eski adla gelen jetonun kabul edilip edilmeyeceği.
 * `createdAtMs`: jetonun açıldığı an. `maxTtlSeconds`: en uzun refresh ömrü; ondan
 * sonra eski çerezlerin hepsi zaten süresi dolmuş olur.
 * shortcut: remove legacy path after cutoff + max refresh TTL (default 2027-01-20), then delete this block.
 */
export function legacyTokenAcceptable({ createdAtMs, maxTtlSeconds, nowMs = Date.now() }) {
  const cutoff = legacyCutoffMs();
  if (nowMs >= cutoff + maxTtlSeconds * 1000) return false; // kesin son
  return Number.isFinite(createdAtMs) && createdAtMs < cutoff;
}

/**
 * Refresh çerezini okur. Dönen `rejected: true` çağıranın 401 dönmesi demektir.
 *
 * Secure modda:
 *   * `__Host-` değeri varsa yalnız o kullanılır; eski ad tamamen yok sayılır
 *     (saldırgan yalnız eski adı atabilir). `__Host-` tekrarlanırsa reddedilir.
 *   * Yalnız eski ad varsa bir kez kabul edilir (`legacy: true`; çağıran
 *     rotasyonla yeni çerezi yazar). Eski ad tekrarlıysa tahmin etmeden reddedilir.
 * Secure olmayan modda yalnız eski ad okunur ve tekrar kuralı aynıdır.
 */
export function readRefreshCookie(req) {
  const empty = { token: null, legacy: false, rejected: false };
  const pick = (name, legacy) => {
    const values = readCookieValues(req, name);
    if (values.length === 0) return null;
    if (values.length > 1 || !values[0]) return { ...empty, rejected: true };
    return { token: values[0], legacy, rejected: false };
  };
  if (!secureFor(req)) return pick(LEGACY_REFRESH_COOKIE, false) ?? empty;
  return pick(HOST_REFRESH_COOKIE, false) ?? pick(LEGACY_REFRESH_COOKIE, true) ?? empty;
}

export function setRefreshCookie(res, token, { remembered, ttlSeconds }) {
  const secure = useSecureCookie(res);
  // Eski adlı çerez (host-only ve eski geniş alan) yeni çerezle birlikte düşer.
  if (secure) clearLegacyCookies(res);
  else clearLegacyDomainCookie(res);
  res.cookie(refreshCookieName(secure), token, {
    ...baseOptions(res),
    // `__Host-` Path=/ ister; çerez zaten api.deployvera.com'a host-only.
    ...(secure ? { path: "/" } : {}),
    // Max-Age yoksa oturum çerezi olur: tarayıcı kapanınca gider.
    ...(remembered ? { maxAge: ttlSeconds * 1000 } : {}),
  });
}

export function clearRefreshCookie(res) {
  // İki adı da temizle: geçiş döneminde tarayıcıda hangisi varsa.
  res.clearCookie(HOST_REFRESH_COOKIE, { ...baseOptions(res), secure: true, path: "/" });
  clearLegacyCookies(res);
}

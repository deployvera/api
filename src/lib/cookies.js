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
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  return isProduction();
};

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
    ...baseOptions(res),
    domain: LEGACY_COOKIE_DOMAIN,
  });
}


  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
    } catch {
    }
  }
}

export function setRefreshCookie(res, token, { remembered, ttlSeconds }) {
    ...baseOptions(res),
    // Max-Age yoksa oturum çerezi olur: tarayıcı kapanınca gider.
    ...(remembered ? { maxAge: ttlSeconds * 1000 } : {}),
  });
}

export function clearRefreshCookie(res) {
}

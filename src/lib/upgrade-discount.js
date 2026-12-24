/**
 * Ücretsiz plandan ücretliye geçiş indirimi (Paddle kuponu).
 *
 * Tutarı Paddle kuponu belirler; burada yalnızca kodun iletilmesi ve metinlerdeki
 * indirim cümlesinin açık/kapalı yönetimi vardır. Ayrıntı: docs/UPGRADE_DISCOUNT.md
 *
 * Ortam değişkenleri (hepsi isteğe bağlı):
 *   UPGRADE_DISCOUNT_CODE    Paddle indirim kodu (varsayılan: kurucu kuponu)
 *   UPGRADE_DISCOUNT_ACTIVE  "false" ise indirim tamamen kapalı (varsayılan: true)
 *   UPGRADE_DISCOUNT_ENDS    İsteğe bağlı ISO bitiş tarihi; verilmezse metinde tarih geçmez
 *   UPGRADE_DISCOUNT_PERCENT Yalnızca metinler için gösterim yüzdesi (varsayılan 50)
 */
export const UPGRADE_DISCOUNT_DEFAULT_CODE = "TM40HZD7AM";
export const UPGRADE_DISCOUNT_DEFAULT_PERCENT = 50;
/** İndirimin kapsamı: kuponun Paddle'daki uygulama kapsamı "All billing periods" (tüm yenilemeler). */
export const UPGRADE_DISCOUNT_SCOPE = "all_renewals";
export const UPGRADE_PLAN_ID = "container-basic";

const CODE_RE = /^[A-Za-z0-9_-]{3,40}$/;

export function sanitizeDiscountCode(value) {
  const code = String(value ?? "").trim();
  return CODE_RE.test(code) ? code : null;
}

export function upgradeDiscountConfig(env = process.env, now = new Date()) {
  const code = sanitizeDiscountCode(env.UPGRADE_DISCOUNT_CODE || UPGRADE_DISCOUNT_DEFAULT_CODE);
  const percentRaw = Number(env.UPGRADE_DISCOUNT_PERCENT ?? UPGRADE_DISCOUNT_DEFAULT_PERCENT);
  const percent = Number.isFinite(percentRaw) && percentRaw > 0 && percentRaw < 100 ? Math.round(percentRaw) : UPGRADE_DISCOUNT_DEFAULT_PERCENT;
  const endsRaw = String(env.UPGRADE_DISCOUNT_ENDS ?? "").trim();
  let endsAt = null;
  let endsInvalid = false;
  if (endsRaw) {
    const parsed = new Date(endsRaw);
    if (Number.isNaN(parsed.getTime())) endsInvalid = true;
    else endsAt = parsed;
  }
  const switchOn = String(env.UPGRADE_DISCOUNT_ACTIVE ?? "true").trim().toLowerCase() !== "false";
  const active = switchOn && Boolean(code) && !endsInvalid && (!endsAt || now.getTime() <= endsAt.getTime());
  return {
    active,
    code: active ? code : null,
    percent,
    scope: UPGRADE_DISCOUNT_SCOPE,
    endsAt: active && endsAt ? endsAt.toISOString() : null,
  };
}

/**
 * Açık uç nokta (GET /payments/paddle/config) için güvenli görünüm. İndirim KODU bilerek
 * yer almaz: uç nokta kimlik doğrulamasızdır ve kod yalnızca sunucu tarafında
 * (resolveUpgradeDiscountCode) eşleştirilir.
 */
export function upgradeOfferPublic(env = process.env, now = new Date()) {
  const cfg = upgradeDiscountConfig(env, now);
  return { active: cfg.active, percent: cfg.percent, scope: cfg.scope, endsAt: cfg.endsAt };
}

/**
 * Yalnızca sunucu içi kullanım (müşteriye giden e-posta bağlantıları): kodu içerir.
 * Hiçbir HTTP yanıtına doğrudan konmamalıdır.
 */
export function upgradeOfferForMail(env = process.env, now = new Date()) {
  const cfg = upgradeDiscountConfig(env, now);
  return { active: cfg.active, code: cfg.code, percent: cfg.percent, scope: cfg.scope, endsAt: cfg.endsAt };
}

/**
 * İstemciden gelen kodu yalnızca yapılandırılmış ve etkin kodla eşleşirse döndürür;
 * aksi halde null (checkout normal fiyatla açılır, hata verilmez). Yönetici test
 * kuponu gibi başka hiçbir kod bu yoldan geçemez.
 */
export function resolveUpgradeDiscountCode(input, env = process.env, now = new Date()) {
  const requested = sanitizeDiscountCode(input);
  if (!requested) return null;
  const cfg = upgradeDiscountConfig(env, now);
  if (!cfg.active || !cfg.code) return null;
  return requested.toLowerCase() === cfg.code.toLowerCase() ? cfg.code : null;
}

/**
 * Panel-API eşdeğerliği (docs/PANEL_API_PARITY_2026-11-25.md).
 *
 * Panelin (user-panel) gizlediği ya da reddettiği her işlem, API'ye curl/MCP ile doğrudan gidildiğinde de
 * reddedilmelidir. Bu dosya o kuralların sunucu tarafındaki saf (veritabanısız) karşılıklarını toplar;
 * rotalar ve kütüphaneler bunları çağırır, `panel-parity.smoke.mjs` sınar.
 */
import { normalizePhone } from "../config/crypto.js";

export class ParityError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ParityError";
    this.code = code;
  }
}

/* ---------------- Internal (iç kurulum) ---------------- */

/**
 * Panel `app/lib/internal-access.ts`: Internal modunda /clientarea/invoices, /tiramisu/invoices ve
 * /tiramisu/plans kapalıdır. API karşılıkları: müşteri faturaları ve ödeme uçları, yönetim fatura ve
 * plan uçları. Yol, `/api` öneki atılmış router yoludur.
 */
const INTERNAL_BLOCKED_API_PATH = /^\/(?:invoices|payments|admin\/invoices|admin\/plans|admin\/revenue|services\/trial|services\/free|referrals)(?:\/|$)/;

/**
 * Internal: hiçbir şey ücretli değildir. Fatura/ödeme/plan uçlarına ek olarak deneme başlatma, ücretsiz paket
 * etkinleştirme, davet indirimi ve ücretli sipariş (POST /services) kapalıdır; proje açmanın tek yolu
 * POST /services/internal-project'tir. Yol, `/api` öneki atılmış router yoludur.
 */
export function isInternalBlockedApiPath(path, method = "GET") {
  const p = String(path || "");
  if (INTERNAL_BLOCKED_API_PATH.test(p)) return true;
  return String(method).toUpperCase() === "POST" && /^\/services\/?$/.test(p);
}

const zeroPrice = "0";
// Paket adları (Starter, Pro...) Workspacede gösterilmez; yanıtlarda nötr adlarla değiştirilir.
const NEUTRAL_PLAN_NAME = { tr: "Kaynak profili", en: "Resource profile", de: "Ressourcenprofil", fr: "Profil de ressources", zh: "资源配置" };
const NEUTRAL_SERVICE_PLAN_NAME = { tr: "Proje", en: "Project", de: "Projekt", fr: "Projet", zh: "项目" };

/** Plan satırından fiyat, deneme ve ödeme sağlayıcısı alanlarını nötrler (alan silinmez, panel şekli bozulmaz). */
export function internalScrubPlan(plan) {
  if (!plan || typeof plan !== "object") return plan;
  return {
    ...plan,
    name: NEUTRAL_PLAN_NAME,
    monthly_price: zeroPrice, yearly_price: zeroPrice, ...("yearly_total" in plan ? { yearly_total: null } : {}),
    trial_days: 0,
    paddle_product_id: null, paddle_monthly_price_id: null, paddle_yearly_price_id: null,
  };
}

/** Hizmet satırından tutar, indirim, deneme, dönem sonu ve abonelik alanlarını nötrler. */
export function internalScrubService(service) {
  if (!service || typeof service !== "object") return service;
  return {
    ...service,
    ...("plan_name" in service ? { plan_name: NEUTRAL_SERVICE_PLAN_NAME } : {}),
    unit_price: zeroPrice, discount_percent: zeroPrice,
    is_trial: false, period_ends_at: null,
    ...("paddle_subscription_id" in service ? { paddle_subscription_id: null } : {}),
  };
}

/**
 * Internal kurulumunda GET /plans, /services, /services/:id ve /me yanıtlarındaki ticari alanları nötrler.
 * Üretim davranışı değişmez (çağıran yalnız Internal modunda uygular). Yol, `/api` öneki atılmış router yoludur.
 */
export function internalScrubCommercialResponse(path, body) {
  if (!body || typeof body !== "object") return body;
  const p = String(path || "").replace(/\/+$/, "");
  if (p === "/plans") {
    return { ...body, ...(Array.isArray(body.plans) ? { plans: body.plans.filter((plan) => plan?.id !== FREE_PLAN_ID).map(internalScrubPlan) } : {}), founderOffer: null };
  }
  if (p === "/services") {
    return Array.isArray(body.services) ? { ...body, services: body.services.map(internalScrubService) } : body;
  }
  if (/^\/services\/[^/]+$/.test(p) && body.service) return { ...body, service: internalScrubService(body.service) };
  if (p === "/me" && body.user) return { ...body, user: { ...body.user, discount_percent: zeroPrice } };
  return body;
}

export function internalScrubCommercialMiddleware(enabled) {
  return (req, res, next) => {
    if (!enabled() || req.method !== "GET" || !/^\/(?:plans|services|me)(?:\/[^/]+)?\/?$/.test(req.path)) return next();
    const sendJson = res.json.bind(res);
    res.json = (body) => sendJson(internalScrubCommercialResponse(req.path, body));
    return next();
  };
}

/* ---------------- Plan özellikleri (dağıtım oluşturma) ---------------- */

export const FREE_PLAN_ID = "container-free";

/**
 * Dağıtım oluşturmada plan kuralları. PATCH uçlarında zaten olan Starter+ kuralları
 * (AUTO_DEPLOY_FREE_FORBIDDEN, PREVIEW_AUTH_FREE_FORBIDDEN) oluşturma ucunda atlanabiliyordu.
 * -> { autoDeploy: boolean } | throw ParityError
 */
export function creationPlanFeatures({ planId, giteaSource = false, requestedAutoDeploy, previewAuthEnabled = false }) {
  const free = planId === FREE_PLAN_ID;
  if (free && previewAuthEnabled) {
    throw new ParityError("PREVIEW_AUTH_FREE_FORBIDDEN", "Proje şifresi Studio ve üzeri ücretli paketlerde açılır.");
  }
  if (free && giteaSource && requestedAutoDeploy === true) {
    throw new ParityError("AUTO_DEPLOY_FREE_FORBIDDEN", "Otomatik Git push dağıtımı Studio ve üzeri ücretli paketlerde açılır.");
  }
  // Eski davranış: Gitea dışı kaynaklarda varsayılan açık. Ücretsiz pakette hiçbir kaynakta açılmaz.
  const autoDeploy = free ? false : (giteaSource ? requestedAutoDeploy === true : true);
  return { autoDeploy };
}

/** Projede açık olan ve ücretsiz pakette bulunmayan özelliklerin müşteriye gösterilecek adları. */
export function paidFeaturesInUse({ deployment, previewAuth = false, publicPort = false }) {
  return [
    deployment.custom_domain && "özel alan adı",
    previewAuth && "proje şifresi",
    publicPort && "özel TCP/UDP portu",
  ].filter(Boolean);
}

/** Açılıştaki eski kayıt onarımı otomatik dağıtımı yalnız 061'in kapattığı, ücretli ve karantinasız projede açar. */
export function legacyAutoDeployRestorable(deployment) {
  return Boolean(deployment) && deployment.source_installation_id == null
    && deployment.plan_id !== FREE_PLAN_ID && !deployment.quarantined_at;
}

/** Panel adımı yalnız rakam kabul eder; sunucu tam sayı ve 1-65535 ister. */
export function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * Panel herkese açık (PUBLIC) kaynakta otomatik dağıtım düğmesini kapatır: depoya webhook kurulamaz.
 * Internal Gitea klon adresli eski kayıtlar yönetilen yoldan geçer.
 */
export function autoDeployToggleBlock({ provider, enabled, managedLegacyGitea = false, resourceKind = "APPLICATION" }) {
  if (!enabled) return null;
  if (String(resourceKind || "APPLICATION").toUpperCase() === "SERVICE") return "AUTO_DEPLOY_UNAVAILABLE";
  const source = String(provider || "PUBLIC").toUpperCase();
  // ZIP: kaynak değişmez (yeni sürüm = yeni yükleme), push tetikleyicisi yoktur.
  if (source === "ZIP" || (source === "PUBLIC" && !managedLegacyGitea)) return "AUTO_DEPLOY_UNAVAILABLE";
  return null;
}

/* ---------------- Kayıt / profil ---------------- */

const SIGNUP_TEXT_LIMITS = { name: 100, surname: 100, address: 500, city: 100, country: 100, zip: 20 };

function validBirthdate(value) {
  const parsed = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value
    && parsed <= new Date();
}

/**
 * Panel kaydı: ad soyad en az 3 karakter (`signup.tsx`), telefon verilirse en az 10 rakam.
 * Panelin göndermediği adres/doğum tarihi/cinsiyet alanları da profil güncellemesiyle aynı kurallarla
 * sınırlanır (önceden doğrulanmadan yazılıyor, uzun ad 500 veriyordu).
 * -> null | { code }
 */
export function signupProfileProblem(body) {
  const input = body && typeof body === "object" ? body : {};
  for (const [key, max] of Object.entries(SIGNUP_TEXT_LIMITS)) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length > max) return { code: key === "name" || key === "surname" ? "NAME_INVALID" : "PROFILE_INVALID" };
  }
  const fullName = `${typeof input.name === "string" ? input.name : ""} ${typeof input.surname === "string" ? input.surname : ""}`.trim();
  if (fullName.length < 3) return { code: "NAME_INVALID" };
  if (input.phone !== undefined && input.phone !== null && input.phone !== "") {
    if (typeof input.phone !== "string" || input.phone.length > 30) return { code: "PROFILE_PHONE_INVALID" };
    const digits = normalizePhone(input.phone);
    if (!digits || digits.length < 10 || digits.length > 15) return { code: "PROFILE_PHONE_INVALID" };
  }
  if (input.birthdate !== undefined && input.birthdate !== null && input.birthdate !== "") {
    if (typeof input.birthdate !== "string" || !validBirthdate(input.birthdate)) return { code: "PROFILE_BIRTHDATE_INVALID" };
  }
  if (input.gender !== undefined && input.gender !== null && input.gender !== "") {
    if (!["MALE", "FEMALE", "OTHER"].includes(String(input.gender).toUpperCase())) return { code: "PROFILE_INVALID" };
  }
  return null;
}

/** Panel profil formunda ad, soyad ve ülke zorunludur; anahtar gönderildiyse boşaltılamaz. */
export const PROFILE_REQUIRED_FIELDS = ["name", "surname", "country"];

export function profileRequiredFieldCleared(input) {
  if (!input || typeof input !== "object") return null;
  for (const key of PROFILE_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    if (value === null || value === undefined || String(value).trim() === "") return key;
  }
  return null;
}

/** Askıdaki hesap itirazı: panel (`login.tsx`) konu >= 3, mesaj >= 10 karakter ister. */
export const SUSPENDED_APPEAL_MIN_MESSAGE = 10;
export function suspendedAppealProblem({ subject, message } = {}) {
  if (String(subject ?? "").trim().length < 3) return "TICKET_SUBJECT_INVALID";
  if (String(message ?? "").trim().length < SUSPENDED_APPEAL_MIN_MESSAGE) return "TICKET_MESSAGE_INVALID";
  return null;
}

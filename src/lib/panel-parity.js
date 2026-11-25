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
  }
  if (free && giteaSource && requestedAutoDeploy === true) {
  }
  // Eski davranış: Gitea dışı kaynaklarda varsayılan açık. Ücretsiz pakette hiçbir kaynakta açılmaz.
  const autoDeploy = free ? false : (giteaSource ? requestedAutoDeploy === true : true);
  return { autoDeploy };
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

import crypto from "node:crypto";

export const NEWSLETTER_LANGUAGES = ["tr", "en", "zh", "de", "fr"];
export const NEWSLETTER_KINDS = ["MARKETING", "NOTICE"];
export const SUBJECT_MAX = 150;
export const BODY_MAX = 5000;

/** Postfix-style local normalisation; the same value is used in tokens and opt-outs. */
export const normalizeEmail = (value) => String(value ?? "").trim().toLowerCase();

const tokenFor = (email, secret) =>
  crypto.createHmac("sha256", secret).update(`newsletter-unsubscribe:${normalizeEmail(email)}`).digest("base64url");

export function unsubscribeToken(email, secret) {
  if (!secret) throw new Error("newsletter secret is not configured");
  return tokenFor(email, secret);
}

export function verifyUnsubscribeToken(email, token, secret) {
  if (!secret || typeof token !== "string" || !token) return false;
  const expected = Buffer.from(tokenFor(email, secret));
  const received = Buffer.from(token);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

const CONFIRM_TTL_SECONDS = 7 * 24 * 3600;
const confirmMac = (email, expiresAt, secret) =>
  crypto.createHmac("sha256", secret).update(`newsletter-confirm:${normalizeEmail(email)}:${expiresAt}`).digest("base64url");

/** Signed, expiring double opt-in token: `<expiresAtUnixSeconds>.<hmac>`. Separate purpose label from unsubscribe tokens. */
export function confirmToken(email, secret, nowMs = Date.now(), ttlSeconds = CONFIRM_TTL_SECONDS) {
  if (!secret) throw new Error("newsletter secret is not configured");
  const expiresAt = Math.floor(nowMs / 1000) + ttlSeconds;
  return `${expiresAt}.${confirmMac(email, expiresAt, secret)}`;
}

export function verifyConfirmToken(email, token, secret, nowMs = Date.now()) {
  if (!secret || typeof token !== "string") return false;
  const [expiresRaw, mac, ...rest] = token.split(".");
  if (!mac || rest.length || !/^\d{1,12}$/.test(expiresRaw)) return false;
  const expiresAt = Number(expiresRaw);
  if (expiresAt < Math.floor(nowMs / 1000)) return false;
  const expected = Buffer.from(confirmMac(email, expiresAt, secret));
  const received = Buffer.from(mac);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

export function confirmUrl(baseUrl, email, secret, nowMs = Date.now()) {
  const query = new URLSearchParams({ e: normalizeEmail(email), t: confirmToken(email, secret, nowMs) });
  return `${baseUrl.replace(/\/+$/, "")}?${query}`;
}

export function unsubscribeUrl(panelUrl, email, secret) {
  const query = new URLSearchParams({ e: normalizeEmail(email), t: unsubscribeToken(email, secret) });
  return `${panelUrl.replace(/\/+$/, "")}/unsubscribe?${query}`;
}

/**
 * Validates the per-language copy. Turkish and English are mandatory because
 * they are the fallbacks; every other language is optional and, when empty,
 * recipients of that language receive English.
 */
export function validateCampaignContent({ kind, subjects, bodies }) {
  if (!NEWSLETTER_KINDS.includes(kind)) return { ok: false, code: "INVALID_KIND" };
  const clean = (source, max) => {
    const out = {};
    for (const lang of NEWSLETTER_LANGUAGES) {
      const value = typeof source?.[lang] === "string" ? source[lang].trim() : "";
      if (value) out[lang] = value;
      if (value.length > max) return null;
    }
    return out;
  };
  const cleanSubjects = clean(subjects, SUBJECT_MAX);
  const cleanBodies = clean(bodies, BODY_MAX);
  if (!cleanSubjects || !cleanBodies) return { ok: false, code: "CONTENT_TOO_LONG" };
  for (const lang of ["tr", "en"]) {
    if (!cleanSubjects[lang] || !cleanBodies[lang]) return { ok: false, code: "TR_EN_REQUIRED" };
  }
  for (const lang of NEWSLETTER_LANGUAGES) {
    if (Boolean(cleanSubjects[lang]) !== Boolean(cleanBodies[lang])) return { ok: false, code: "SUBJECT_BODY_MISMATCH" };
  }
  if (Object.values(cleanSubjects).some((value) => /[\r\n]/.test(value))) return { ok: false, code: "INVALID_SUBJECT" };
  return { ok: true, subjects: cleanSubjects, bodies: cleanBodies };
}

/** Falls back to English, then Turkish, when a language has no copy. */
export function copyFor(language, subjects, bodies) {
  const lang = [language, "en", "tr"].find((candidate) => subjects?.[candidate] && bodies?.[candidate]);
  return { lang, subject: subjects[lang], body: bodies[lang] };
}

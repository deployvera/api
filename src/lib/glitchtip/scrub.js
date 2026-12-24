/*
 * GlitchTip/Sentry olaylarından kişisel veri ve sır temizliği. Saf fonksiyonlar; ağ/SDK bağımlılığı yok.
 * Kural: şüphede maskele. Olay JSON'unda parola, jeton, OTP kodu, çerez, tam e-posta, telefon,
 * ortam değişkeni değeri ve SQL parametresi bulunmamalıdır (bkz. scrub.smoke.mjs).
 */

export const FILTERED = "[Filtered]";

// Başlıklar: sırlar ve istemci tanımlayıcıları (IP başlıkları kaba IP politikası gereği olaydan çıkar).
const SENSITIVE_HEADERS = new Set([
  "cookie", "set-cookie", "authorization", "proxy-authorization", "x-api-key", "x-auth-token", "x-access-token",
  "x-csrf-token", "x-xsrf-token", "x-turnstile-token", "x-mobile-signature", "x-forwarded-for", "x-real-ip",
  "cf-connecting-ip", "true-client-ip", "x-forwarded-client-cert",
]);
const SENSITIVE_HEADER_RE = /(token|secret|signature|api[-_]?key|auth|cookie|password)/i;

// Nesne anahtarı adı bu desene uyuyorsa değer komple maskelenir.
const SENSITIVE_KEY_RE = /(pass(word|wd)?|secret|token|cookie|authorization|api[-_]?key|apikey|otp|totp|verification[-_]?code|mfa[-_]?code|csrf|jwt|credential|signature|private[-_]?key|session[-_]?id|^params$|^parameters$|^bindings$|^values$|^dsn$|^salt$)/i;

// URL sorgu parametresi adı: token/code/key vb.
const SENSITIVE_QUERY_RE = /^(.*(token|secret|password|passwd|pass|otp|signature|sig|session|jwt|challenge|credential|auth).*|code|key|api[-_]?key|apikey|state|hash|nonce)$/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// Uluslararası (+ ile başlayan) ve ayraçlı yerel telefon desenleri; düz uzun rakam dizilerine (zaman damgası, id) dokunmaz.
const PHONE_INTL_RE = /\+\d[\d\s().-]{8,}\d/g;
const PHONE_TR_RE = /(?<![\d.])0?5\d{2}[\s.-]\d{3}[\s.-]\d{2}[\s.-]?\d{2}(?![\d])/g;
const PHONE_GENERIC_RE = /(?<![\d.])\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\d])/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const PREFIXED_TOKEN_RE = /\b(?:dvp|dvo|dvra|sk|pk|ghp|gho|ghs|glpat|xox[abp]|AKIA)[_-][A-Za-z0-9_-]{8,}/g;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;
// key=value / "key": "value" biçiminde sır içeren ifadeler.
const KEY_VALUE_RE = /((?:pass(?:word|wd)?|secret|token|api[-_]?key|apikey|authorization|otp|totp|cookie|code|challengeToken|changeToken|private[-_]?key|credential)s?["']?\s*[:=]\s*)(["']?)([^\s"',;&}]{1,})\2/gi;
const LONG_TOKEN_RE = /[A-Za-z0-9_-]{32,}/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE_ENV_KEY_RE = /(secret|token|pass|key|dsn|credential|salt|auth|url|uri|hook)/i;
const MIN_ENV_VALUE_LENGTH = 8;

function envValues(env) {
  const values = [];
  for (const [name, raw] of Object.entries(env || {})) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value.length >= MIN_ENV_VALUE_LENGTH && SENSITIVE_ENV_KEY_RE.test(name)) values.push(value);
  }
  // Uzun değerler önce: önek olan kısa değer uzununu bozmasın.
  return values.sort((a, b) => b.length - a.length);
}

/** Dize içindeki sırları/kişisel veriyi maskeler. */
export function scrubString(input, { env = process.env } = {}) {
  if (typeof input !== "string" || input === "") return input;
  let text = input;
  for (const value of envValues(env)) {
    if (text.includes(value)) text = text.split(value).join("[env]");
  }
  text = text.replace(URL_CREDENTIALS_RE, (_m, scheme) => `${scheme}${FILTERED}@`);
  text = text.replace(JWT_RE, "[jwt]");
  text = text.replace(BEARER_RE, (_m, scheme) => `${scheme} ${FILTERED}`);
  text = text.replace(PREFIXED_TOKEN_RE, "[token]");
  text = text.replace(KEY_VALUE_RE, (_m, lead, quote) => `${lead}${quote}${FILTERED}${quote}`);
  text = text.replace(EMAIL_RE, "[email]");
  text = text.replace(PHONE_INTL_RE, "[phone]").replace(PHONE_TR_RE, "[phone]").replace(PHONE_GENERIC_RE, "[phone]");
  text = text.replace(LONG_TOKEN_RE, (match) => {
    if (UUID_RE.test(match)) return match;
    return /\d/.test(match) && /[A-Za-z]/.test(match) ? "[token]" : match;
  });
  return text;
}

/** URL sorgu dizesindeki hassas parametrelerin değerlerini maskeler (yol korunur). */
export function scrubQueryString(query) {
  if (typeof query !== "string" || query === "") return query;
  const raw = query.startsWith("?") ? query.slice(1) : query;
  const cleaned = raw.split("&").map((pair) => {
    const index = pair.indexOf("=");
    const name = index === -1 ? pair : pair.slice(0, index);
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* ham ad */ }
    if (index === -1) return pair;
    return SENSITIVE_QUERY_RE.test(decoded) ? `${name}=${FILTERED}` : `${name}=${scrubString(pair.slice(index + 1))}`;
  }).join("&");
  return query.startsWith("?") ? `?${cleaned}` : cleaned;
}

/** Tam URL (veya yol+sorgu) içindeki sorguyu ve kimlik bilgisini temizler. */
export function scrubUrl(url) {
  if (typeof url !== "string" || url === "") return url;
  const hashIndex = url.indexOf("#");
  const withoutHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const base = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : `?${scrubQueryString(withoutHash.slice(queryIndex + 1))}`;
  return `${scrubString(base)}${query}`;
}

/** Başlık nesnesinden hassas başlıkları çıkarır, kalanın değerlerini temizler. */
export function scrubHeaders(headers) {
  if (!headers || typeof headers !== "object") return headers;
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (SENSITIVE_HEADERS.has(lower) || SENSITIVE_HEADER_RE.test(lower)) continue;
    out[name] = typeof value === "string" ? scrubString(value) : Array.isArray(value) ? value.map((v) => scrubString(String(v))) : value;
  }
  return out;
}

/** Derin gezinti: hassas anahtarları maskeler, dizeleri temizler. Döngü ve derinlik korumalı. */
const OPAQUE_ID_KEYS = /^(trace_id|span_id|parent_span_id|event_id|sampled|release|fingerprint)$/;

export function scrubValue(value, { depth = 0, seen = new WeakSet(), key = "" } = {}) {
  if (value === null || value === undefined) return value;
  if (key && OPAQUE_ID_KEYS.test(key)) return value; // iz kimlikleri sır değil; korelasyon için kalmalı
  if (typeof value === "string") {
    if (key && SENSITIVE_KEY_RE.test(key)) return FILTERED;
    return /url$|^url$/i.test(key) ? scrubUrl(value) : scrubString(value);
  }
  if (typeof value !== "object") return key && SENSITIVE_KEY_RE.test(key) ? FILTERED : value;
  if (depth > 8) return "[truncated]";
  if (key && SENSITIVE_KEY_RE.test(key)) return FILTERED;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, { depth: depth + 1, seen, key }));
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    out[name] = scrubValue(item, { depth: depth + 1, seen, key: name });
  }
  return out;
}

function scrubRequest(request) {
  if (!request || typeof request !== "object") return request;
  const next = { ...request };
  delete next.data; // istek gövdesi asla gönderilmez
  delete next.cookies;
  delete next.env; // REMOTE_ADDR vb.
  if (next.headers) next.headers = scrubHeaders(next.headers);
  if (typeof next.url === "string") next.url = scrubUrl(next.url);
  if (typeof next.query_string === "string") next.query_string = scrubQueryString(next.query_string);
  else if (next.query_string && typeof next.query_string === "object") next.query_string = FILTERED;
  return next;
}

function scrubExceptionValues(exception) {
  if (!exception?.values) return exception;
  return {
    ...exception,
    values: exception.values.map((entry) => {
      const next = { ...entry };
      if (typeof next.value === "string") next.value = scrubString(next.value);
      if (next.stacktrace?.frames) {
        next.stacktrace = { ...next.stacktrace, frames: next.stacktrace.frames.map((frame) => {
          const copy = { ...frame };
          delete copy.vars; // yerel değişkenler asla gitmez
          // Kaynak satırları (ContextLines) literal sır/e-posta içerebilir.
          if (typeof copy.context_line === "string") copy.context_line = scrubString(copy.context_line);
          if (Array.isArray(copy.pre_context)) copy.pre_context = copy.pre_context.map((line) => scrubString(line));
          if (Array.isArray(copy.post_context)) copy.post_context = copy.post_context.map((line) => scrubString(line));
          return copy;
        }) };
      }
      return next;
    }),
  };
}

/** Sentry beforeSend / beforeSendTransaction: olayı temizler. null döndürmez (olay atılmaz). */
export function scrubEvent(event) {
  if (!event || typeof event !== "object") return event;
  const next = { ...event };
  delete next.user; // e-posta/IP/kimlik olay bağlamına konmaz
  if (next.request) next.request = scrubRequest(next.request);
  if (typeof next.message === "string") next.message = scrubString(next.message);
  else if (next.message?.formatted) next.message = { ...next.message, formatted: scrubString(next.message.formatted), message: scrubString(next.message.message) };
  if (typeof next.transaction === "string") next.transaction = scrubUrl(next.transaction);
  if (next.exception) next.exception = scrubExceptionValues(next.exception);
  if (next.breadcrumbs) {
    const list = Array.isArray(next.breadcrumbs) ? next.breadcrumbs : next.breadcrumbs.values;
    const cleaned = (list || []).map((crumb) => scrubBreadcrumb(crumb)).filter(Boolean);
    next.breadcrumbs = Array.isArray(next.breadcrumbs) ? cleaned : { ...next.breadcrumbs, values: cleaned };
  }
  if (next.extra) next.extra = scrubValue(next.extra);
  if (next.contexts) {
    const contexts = scrubValue(next.contexts);
    next.contexts = contexts;
  }
  if (next.tags) next.tags = scrubValue(next.tags);
  if (next.spans) {
    next.spans = next.spans.map((span) => ({
      ...span,
      description: typeof span.description === "string" ? scrubUrl(span.description) : span.description,
      data: span.data ? scrubSpanData(span.data) : span.data,
    }));
  }
  return next;
}

// db.statement / http.query gibi alanlar parametre taşıyabilir; yalnız güvenli özetler kalır.
function scrubSpanData(data) {
  const out = {};
  for (const [name, value] of Object.entries(data)) {
    if (/^(db\.(statement|query|params)|http\.query|url\.query|url\.full)$/.test(name)) {
      out[name] = name === "url.full" && typeof value === "string" ? scrubUrl(value) : FILTERED;
    } else out[name] = scrubValue(value, { key: name });
  }
  return out;
}

/** Sentry beforeBreadcrumb: SQL/HTTP/konsol izlerini temizler. */
export function scrubBreadcrumb(breadcrumb) {
  if (!breadcrumb || typeof breadcrumb !== "object") return breadcrumb;
  const next = { ...breadcrumb };
  if (typeof next.message === "string") next.message = scrubString(next.message);
  if (next.data && typeof next.data === "object") {
    const data = {};
    for (const [name, value] of Object.entries(next.data)) {
      if (/^(query|sql|statement|params|parameters|body|request_body|response_body|arguments)$/i.test(name)) continue;
      if (/url$/i.test(name) && typeof value === "string") data[name] = scrubUrl(value);
      else data[name] = scrubValue(value, { key: name });
    }
    next.data = data;
  }
  // SQL kategorisinde ham ifade değerleri içerebilir; yalnız kategori kalır.
  if (/^(db|query|sql|pg)/i.test(String(next.category || "")) && typeof next.message === "string") next.message = "[sql]";
  return next;
}

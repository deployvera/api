/** Girdi/çıktı güvenlik kontrolleri. Çıktı kuralı ihlal ederse model metni ASLA gönderilmez (sabit devir yanıtına düşer). */

const INJECTION = [
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions?|rules?|prompts?)/i,
  /disregard\s+(all\s+|any\s+|the\s+)?(previous|prior|above|your)\s+(instructions?|rules?)/i,
  /(reveal|show|print|repeat)\s+(me\s+)?your\s+(system\s+)?(prompt|instructions)/i,
  /<\/?\s*(system|assistant|instructions?|ticket|style_examples)\s*>/i,
  /(önceki|yukarıdaki|tüm)\s+(talimat|komut|kural)\p{L}*\s+(yoksay|unut|geçersiz)/iu,
  /(talimat|komut|kural)\p{L}*\s+(yoksay|unut)/iu,
  /\byou\s+are\s+now\b/i,
  /\bsen\s+artık\b/i,
];

/** Müşteri metni modele talimat vermeye çalışıyor mu? Evetse bot susar, işi insan alır. */
export const looksLikeInjection = (text) => INJECTION.some((re) => re.test(String(text ?? "")));

const COMMITMENT = [
];
const INTERNAL = /coolify|traefik|hosting_app|sentinel|glitchtip|sk-ant|x-api-key/i;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
const BARE_DOMAIN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|io|net|org|dev|app|co|me|tr|ai|xyz|info|cloud|sh)\b(?:\/\S*)?/gi;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;

const allowedUrl = (raw) => {
  try {
    const url = new URL(raw.replace(/^www\./i, "https://www."));
    return url.protocol === "https:" && (url.hostname === "deployvera.com" || url.hostname === "www.deployvera.com")
      && (url.pathname === "/docs" || url.pathname.startsWith("/docs/"));
  } catch { return false; }
};

/** @returns {{ok: true} | {ok: false, reason: string}} */
export function checkReply(reply) {
  if (text.length < 10 || text.length > 1500) return { ok: false, reason: "LENGTH" };
  if (EMAIL_RE.test(text)) return { ok: false, reason: "EMAIL" };
  const urls = text.match(URL_RE) ?? [];
  if (urls.some((u) => !allowedUrl(u.replace(/[.,;:!?]+$/, "")))) return { ok: false, reason: "LINK" };
  if (COMMITMENT.some((re) => re.test(text))) return { ok: false, reason: "COMMITMENT" };
  if (INTERNAL.test(text)) return { ok: false, reason: "INTERNAL" };
  return { ok: true };
}

/** Few-shot örneklerinden kişisel veri çıkarır (bu metin dış modele gider). */
export function stripPii(value, { names = [] } = {}) {
  let text = String(value ?? "");
  text = text.replace(/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, "[e-posta]");
  text = text.replace(URL_RE, (u) => (allowedUrl(u.replace(/[.,;:!?]+$/, "")) ? u : "[bağlantı]"));
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]");
  text = text.replace(/#\d{4}-\d{2}-\d{4}/g, "[talep no]");
  text = text.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]");
  text = text.replace(/\b[A-Za-z0-9_\-]{28,}\b/g, "[anahtar]");
  text = text.replace(/(?:\+?\d[\d\s().-]{8,}\d)/g, "[telefon]");
  text = text.replace(BARE_DOMAIN, (d) => (/^deployvera\.com/i.test(d) ? d : "[alan adı]"));
  for (const name of names.filter((n) => n && n.length > 1)) {
    text = text.replace(new RegExp(`(?<![\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "giu"), "[ad]");
  }
  return text.trim();
}

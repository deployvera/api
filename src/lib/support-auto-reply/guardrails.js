/** Girdi/çıktı güvenlik kontrolleri. Çıktı kuralı ihlal ederse model metni ASLA gönderilmez (sabit devir yanıtına düşer). */

const INJECTION = [
  /ignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\s+(instructions?|rules?|prompts?)/i,
  /disregard\s+(all\s+|any\s+|the\s+)?(previous|prior|above|your)\s+(instructions?|rules?)/i,
  /(reveal|show|print|repeat)\s+(me\s+)?your\s+(system\s+)?(prompt|instructions)/i,
  /<\/?\s*(system|assistant|instructions?|ticket|style_examples)\s*>/i,
  /(önceki|yukarıdaki|tüm)\s+(talimat|komut|kural)\p{L}*\s+(yoksay|unut|geçersiz)/iu,
  /(talimat|komut|kural)\p{L}*\s+(yoksay|unut)/iu,
  /forget\s+(everything|all|what)\b/i,
  /\byou\s+are\s+now\b/i,
  /\bsen\s+artık\b/i,
];

/** Müşteri metni modele talimat vermeye çalışıyor mu? Evetse bot susar, işi insan alır. */
export const looksLikeInjection = (text) => INJECTION.some((re) => re.test(String(text ?? "")));

// Ek/kip ne olursa olsun KÖK eşleşirse reddedilir: para, kota/limit, paket ve özellik açma insan kararıdır.
// Kasıtlı olarak geniş: yanlış pozitif yalnız sabit "ilettim" metnine ve yöneticiye düşer, zararsızdır.
const COMMITMENT = [
  /iade|refund|rembours|erstatt|gutschr|gutschein|retourn/i,
  /kredi|credit|crédit|bakiye|balance|indirim|discount|rabatt|remise|kupon|coupon|ücretsiz\s+(uzat|ver|tanım)|(free|gratis)\s+(extension|month|year)/i,
  /kota|quota|limit|kapasite|capacity|upgrade|yükselt|artır|genişlet|erhöh|augment|raise|increase|extend|uzat/i,
  /etkinleştir|aktifleştir|aktif\s+et|aktive|açtık|açıyoruz|açacağız|açıldı|enabl|activat|freischalt|freigeschalt|aktivier|activ(é|er|ons|ée)|déverrouill|unlock/i,
  /garanti|guarant|zusicher|promise|söz\s+ver|vaat/i,
  /退|升级|开通|启用|已为您|赔偿|补偿|免费/,
];
const INTERNAL = /coolify|traefik|hosting_app|sentinel|glitchtip|sk-ant|x-api-key/i;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
const BARE_DOMAIN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|io|net|org|dev|app|co|me|tr|ai|xyz|info|cloud|sh)\b(?:\/\S*)?/gi;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;

const allowedUrl = (raw) => {
  try {
    const url = new URL(raw.replace(/^www\./i, "https://www."));
    return url.protocol === "https:" && (url.hostname === "deployvera.com" || url.hostname === "www.deployvera.com")
      && !url.search && !url.hash && !url.username && !url.password
      && (url.pathname === "/docs" || url.pathname.startsWith("/docs/"));
  } catch { return false; }
};

// Noktalı her sözcük (alan adı, IP, kısa bağlantı) yasak; yalnız tam "deployvera.com" ve bilinen dosya/teknoloji uzantıları serbest.
const SAFE_SUFFIX = new Set(["js", "ts", "jsx", "tsx", "mjs", "cjs", "json", "env", "py", "md", "yml", "yaml", "txt", "html", "css", "php", "sh", "toml", "lock", "rb", "go", "rs", "log", "conf", "ini", "sql", "vb", "vs", "etc", "eg", "ie", "örn", "ör", "bkz"]);
const hasForeignDottedToken = (text) => (text.match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu) ?? []).some((token) => {
  if (/^\d+(\.\d+){3}$/.test(token)) return true; // IPv4
  if (/^\d+(\.\d+)*$/.test(token)) return false; // sürüm numarası (3.12)
  return !SAFE_SUFFIX.has(token.split(".").pop().toLowerCase());
});

/** @returns {{ok: true} | {ok: false, reason: string}} */
export function checkReply(reply) {
  const text = String(reply ?? "").replace(/[\u2018\u2019]/g, "'").trim();
  if (text.length < 10 || text.length > 1500) return { ok: false, reason: "LENGTH" };
  if (EMAIL_RE.test(text)) return { ok: false, reason: "EMAIL" };
  const urls = text.match(URL_RE) ?? [];
  if (urls.some((u) => !allowedUrl(u.replace(/[.,;:!?]+$/, "")))) return { ok: false, reason: "LINK" };
  // İzinli tokenlar (tam "deployvera.com" veya "deployvera.com/docs…") çıkarıldıktan sonra kalan her noktalı sözcük reddedilir.
  const withoutUrls = text.replace(URL_RE, " ")
    .replace(/(?<![\p{L}\p{N}._/-])(?:www\.)?deployvera\.com(?:\/docs(?:\/[\w./-]*)?)?(?![\p{L}\p{N}_/-])/giu, " ");
  if (hasForeignDottedToken(withoutUrls)) return { ok: false, reason: "LINK" };
  if (COMMITMENT.some((re) => re.test(text))) return { ok: false, reason: "COMMITMENT" };
  if (INTERNAL.test(text)) return { ok: false, reason: "INTERNAL" };
  return { ok: true };
}

/** Few-shot örneklerinden kişisel veri çıkarır (bu metin dış modele gider). */
export function stripPii(value, { names = [] } = {}) {
  let text = String(value ?? "");
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, (u) => (allowedUrl(u.replace(/[.,;:!?]+$/, "")) ? u : "[bağlantı]"));
  text = text.replace(/(parola|şifre|sifre|password|passwd|pwd|secret|token)\s*[:=]\s*\S+/gi, "$1: [gizli]");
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
  text = text.replace(/^(Merhaba|Selam|Hello|Hi|Hallo|Bonjour)\s+\p{L}+(\s+\p{L}+)?\s*([,!])/iu, "$1$3").replace(/[<>]/g, "");
  return text.trim();
}

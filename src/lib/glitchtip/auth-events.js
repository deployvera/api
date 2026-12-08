/*
 * Kimlik doğrulama başarısızlıklarını GlitchTip'e UYARI düzeyinde olay olarak bildirir.
 *
 * Gönderilen alanlar (yalnız bunlar): tür (kind), sonuç (outcome), tuzlu hesap özeti, kaba IP (IPv4 /24, IPv6 /48),
 * user-agent ailesi. Parola, jeton, OTP kodu ve tam e-posta bu modüle hiç GİRMEZ: çağıran yalnız "hesap tanımlayıcısı"
 * verir (e-posta ya da kullanıcı id'si), burada hemen özetlenir ve ham değer bırakılır.
 *
 * Sel koruması: aynı (tür, özet) için dakikada en fazla 1 olay; küresel dakikada en fazla 60 olay. Kısılan olaylar
 * sayılır, sonraki olayda `suppressed_count` / `global_suppressed_count` ekstra alanı olarak taşınır.
 * HTTP yanıtlarına hiçbir etkisi yoktur; hata fırlatmaz.
 */
import crypto from "node:crypto";

export const AUTH_FAILURE_KINDS = Object.freeze([
  "wrong_password", "unknown_user", "locked", "mfa_failed", "otp_failed", "turnstile_failed", "token_invalid", "rate_limited",
  // Listede olmayan ek tür: parola sıfırlama jetonu/zorunlu parola değişikliği jetonu geçersiz.
  "reset_failed",
]);

const PER_KEY_WINDOW_MS = 60_000;
const GLOBAL_WINDOW_MS = 60_000;
const GLOBAL_MAX_PER_WINDOW = 60;
const MAX_TRACKED_KEYS = 5000;

/** IPv4 -> a.b.c.0/24, IPv6 -> ilk 3 hextet ::/48; çözülemezse "unknown". Ham IP asla döndürülmez. */
export function coarseIp(ip) {
  const value = String(ip ?? "").trim().replace(/^\[|\]$/g, "").split("%")[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  const v4 = mapped ? mapped[1] : value;
  const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (m4) {
    const parts = m4.slice(1).map(Number);
    if (parts.every((n) => n >= 0 && n <= 255)) return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
    return "unknown";
  }
  if (value.includes(":") && /^[0-9a-f:.]+$/i.test(value)) {
    const [head, tail = ""] = value.split("::");
    if (value.split("::").length > 2) return "unknown";
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    const missing = value.includes("::") ? 8 - h.length - t.length : 0;
    if (missing < 0) return "unknown";
    const full = value.includes("::") ? [...h, ...Array(missing).fill("0"), ...t] : h;
    if (full.length !== 8 || full.some((x) => !/^[0-9a-f]{1,4}$/i.test(x))) return "unknown";
    return `${full.slice(0, 3).map((x) => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/48`;
  }
  return "unknown";
}

/** User-Agent'tan yalnız aile adı (sürüm/cihaz bilgisi yok). */
export function uaFamily(userAgent) {
  const ua = String(userAgent ?? "");
  if (!ua) return "none";
  const rules = [
    [/bot|crawler|spider|slurp/i, "bot"], [/curl\//i, "curl"], [/wget\//i, "wget"], [/python|aiohttp|httpx|requests/i, "python"],
    [/go-http-client/i, "go-http"], [/node|undici|axios|got\//i, "node"], [/okhttp/i, "okhttp"], [/postman/i, "postman"],
    [/Edg(e|A|iOS)?\//i, "edge"], [/OPR\/|Opera/i, "opera"], [/Firefox|FxiOS/i, "firefox"], [/Chrome|CriOS|Chromium/i, "chrome"],
    [/Safari/i, "safari"], [/CFNetwork|Darwin/i, "apple-native"], [/Dart|Flutter|ReactNative/i, "mobile-app"],
  ];
  for (const [re, name] of rules) if (re.test(ua)) return name;
  return "other";
}

let processFallbackSalt = null;
/**
 * Tuz: GLITCHTIP_HASH_SALT; yoksa SESSION_SECRET'tan etiketli HMAC türetimi (sabit kod içi değer yok);
 * ikisi de yoksa süreç ömürlük rastgele tuz (özetler yeniden başlatmada değişir, ama tahmin edilemez).
 */
export function deriveSalt(env = process.env) {
  const explicit = String(env.GLITCHTIP_HASH_SALT || "").trim();
  if (explicit) return explicit;
  const session = String(env.SESSION_SECRET || "").trim();
  if (session) return crypto.createHmac("sha256", session).update("glitchtip-account-hash-v1").digest("hex");
  processFallbackSalt ??= crypto.randomBytes(32).toString("hex");
  return processFallbackSalt;
}

/** Tuzlu HMAC-SHA256 özeti (ilk 24 hex). Girdi e-posta ise küçük harfe indirilir; ham değer saklanmaz. */
export function hashAccount(identifier, salt) {
  const normalized = String(identifier ?? "").trim().toLowerCase();
  if (!normalized) return "none";
  return crypto.createHmac("sha256", salt).update(normalized).digest("hex").slice(0, 24);
}

export function createAuthEventReporter({
  capture,
  enabled = () => Boolean(process.env.GLITCHTIP_DSN),
  now = () => Date.now(),
  env = process.env,
  log = () => {},
} = {}) {
  const perKey = new Map(); // "kind:hash" -> { lastAt, suppressed }
  let windowStart = 0;
  let windowCount = 0;
  let globalSuppressed = 0;

  function prune(at) {
    if (perKey.size < MAX_TRACKED_KEYS) return;
    for (const [key, entry] of perKey) if (at - entry.lastAt >= PER_KEY_WINDOW_MS) perKey.delete(key);
    if (perKey.size >= MAX_TRACKED_KEYS) perKey.clear(); // saldırı altında bellek sınırı: sıfırla
  }

  /**
   * @param {{kind: string, outcome?: string, account?: string, ip?: string, userAgent?: string, route?: string}} input
   * @returns {"sent"|"suppressed"|"global_suppressed"|"disabled"|"invalid"}
   */
  function report({ kind, outcome = "failure", account = "", ip = "", userAgent = "", route = "" } = {}) {
    try {
      if (!enabled()) return "disabled";
      if (!AUTH_FAILURE_KINDS.includes(kind)) return "invalid";
      const at = now();
      const accountHash = hashAccount(account, deriveSalt(env));
      const key = `${kind}:${accountHash}`;

      const entry = perKey.get(key);
      if (entry && at - entry.lastAt < PER_KEY_WINDOW_MS) {
        entry.suppressed += 1;
        return "suppressed";
      }
      if (at - windowStart >= GLOBAL_WINDOW_MS) { windowStart = at; windowCount = 0; }
      if (windowCount >= GLOBAL_MAX_PER_WINDOW) {
        globalSuppressed += 1;
        if (entry) entry.suppressed += 1;
        return "global_suppressed";
      }
      windowCount += 1;
      prune(at);

      const family = uaFamily(userAgent);
      const extra = {
        kind, outcome: String(outcome).slice(0, 40), account_hash: accountHash, ip_prefix: coarseIp(ip), ua_family: family,
        suppressed_count: entry?.suppressed ?? 0,
        global_suppressed_count: globalSuppressed,
      };
      if (route) extra.route = String(route).slice(0, 60);
      perKey.set(key, { lastAt: at, suppressed: 0 });
      globalSuppressed = 0;

      capture({
        level: "warning",
        message: `auth_failure:${kind}`,
        logger: "auth",
        fingerprint: [kind],
        tags: { auth_kind: kind, auth_outcome: extra.outcome, ua_family: family },
        extra,
      });
      return "sent";
    } catch (error) {
      try { log(`[glitchtip] kimlik olayı gönderilemedi: ${error?.message}`); } catch { /* yut */ }
      return "invalid";
    }
  }

  return { report, _state: () => ({ keys: perKey.size, windowCount, globalSuppressed }) };
}

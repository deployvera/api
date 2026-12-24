/**
 * Destek otomatik yanıtı ayarları. Bayrak KAPALIYKEN (varsayılan) hiçbir şey çalışmaz. Açıkken eksik anahtar/tarih
 * API'yi durdurmaz; özellik "disabled" kalır ve nedeni (DEĞERİ değil) döner.
 */
export const DEFAULT_MODEL = "claude-haiku-5-5";

const int = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};

export function loadSupportAutoReplyConfig(env = process.env) {
  if (String(env.SUPPORT_AUTO_REPLY_ENABLED ?? "").trim().toLowerCase() !== "true") return { enabled: false, reason: "FLAG_OFF" };
  const apiKey = String(env.ANTHROPIC_API_KEY ?? "").trim();
  if (!apiKey) return { enabled: false, reason: "NO_API_KEY" };
  // Eski taleplere dokunmamak için zorunlu: yalnız bu andan SONRA açılan talepler yanıtlanır.
  const since = new Date(String(env.SUPPORT_AUTO_REPLY_SINCE ?? ""));
  if (Number.isNaN(since.getTime())) return { enabled: false, reason: "NO_SINCE" };
  const config = {
    enabled: true,
    model: String(env.SUPPORT_AUTO_REPLY_MODEL || DEFAULT_MODEL).trim(),
    since,
    intervalMs: int(env.SUPPORT_AUTO_REPLY_INTERVAL_MS, 30_000, 5_000, 300_000),
    minAgeSeconds: int(env.SUPPORT_AUTO_REPLY_MIN_AGE_SECONDS, 20, 0, 600),
    maxAgeMinutes: int(env.SUPPORT_AUTO_REPLY_MAX_AGE_MINUTES, 30, 5, 1440),
    maxPerCustomerPerDay: int(env.SUPPORT_AUTO_REPLY_MAX_PER_CUSTOMER_DAY, 4, 1, 50),
    timeoutMs: int(env.SUPPORT_AUTO_REPLY_TIMEOUT_MS, 20_000, 3_000, 60_000),
    batch: 3,
    styleExamples: int(env.SUPPORT_AUTO_REPLY_STYLE_EXAMPLES, 8, 0, 20),
  };
  // Sır, console.log/JSON.stringify ile kazara dökülmesin.
  Object.defineProperty(config, "apiKey", { value: apiKey, enumerable: false });
  return Object.freeze(config);
}

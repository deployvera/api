/*
 * Cloudflare Turnstile doğrulaması (karar 2026-11-23): botlar var olmayan adreslerle kayıt olup
 * her OTP postasında hard-bounce üretiyordu. TURNSTILE_SECRET_KEY yoksa özellik kapalıdır
 * (anahtarlar gelmeden dağıtım hiçbir şeyi bozmaz). Cloudflare'a ulaşılamazsa AÇIK geçer
 * (gerçek kullanıcı kilitlenmez) ve operasyon uyarısı yazılır. Gizli anahtar ve jeton asla loglanmaz.
 */
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 5000;
const MAX_TOKEN_LENGTH = 2048;

export async function verifyTurnstile(token, ip, { env = process.env, fetchImpl = globalThis.fetch, warn = console.warn } = {}) {
  const secret = String(env.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) return { ok: true, skipped: true };
  const value = typeof token === "string" ? token.trim() : "";
  if (!value || value.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "MISSING_TOKEN" };
  try {
    const body = new URLSearchParams({ secret, response: value });
    if (ip && ip !== "unknown") body.set("remoteip", String(ip));
    const response = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    return result?.success === true ? { ok: true } : { ok: false, reason: "REJECTED" };
  } catch (error) {
    warn(`[turnstile] Cloudflare doğrulaması başarısız, istek açık geçirildi: ${error?.name || "Error"}`);
    return { ok: true, failedOpen: true };
  }
}

/** Express ara katmanı: gövdedeki `turnstileToken` alanını doğrular; hata 400 CAPTCHA_FAILED. */
export function requireTurnstile({ ipFrom, verify = verifyTurnstile, onFail = null } = {}) {
  return async (req, res, next) => {
    const result = await verify(req.body?.turnstileToken, ipFrom ? ipFrom(req) : undefined);
    if (result.ok) return next();
    // Yan kanal bildirimi (GlitchTip); yanıtı etkilemez, hata yutulur.
    try { onFail?.(req, result.reason || "REJECTED"); } catch { /* yut */ }
    return res.status(400).json({ status: "Captcha verification failed", code: "CAPTCHA_FAILED" });
  };
}

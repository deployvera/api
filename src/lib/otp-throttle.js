/*
 * Adres başına OTP kısıtı (karar 2026-11-23): bir adrese 60 sn'de en fazla 1, 24 saatte en fazla 5 kod.
 * Adresin var olup olmadığına bakmaz (yanıt hesap varlığını sızdırmaz). Redis erişilemezse açık geçer;
 * issueOtp içindeki reserveAuthMail bütçesi (kapalı geçer) ayrıca korur.
 */
import crypto from "node:crypto";

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
};
export const otpThrottleLimits = (env = process.env) => ({
  cooldownSeconds: num(env.OTP_EMAIL_COOLDOWN_SECONDS, 60),
  dailyLimit: num(env.OTP_EMAIL_DAILY_LIMIT, 5),
});

const hash = (email) => crypto.createHash("sha256").update(String(email).trim().toLowerCase()).digest("hex");

export function createOtpThrottle(redis, { env = process.env, warn = console.warn } = {}) {
  return {
    /** {allowed:true} veya {allowed:false, retryAfterSeconds}. */
    async reserve(email) {
      const { cooldownSeconds, dailyLimit } = otpThrottleLimits(env);
      const id = hash(email);
      const cooldownKey = `otp-throttle:v1:cooldown:${id}`;
      const dayKey = `otp-throttle:v1:day:${id}`;
      try {
        const fresh = await redis.set(cooldownKey, "1", { EX: cooldownSeconds, NX: true });
        if (!fresh) {
          const ttl = Number(await redis.ttl(cooldownKey));
          return { allowed: false, retryAfterSeconds: ttl > 0 ? ttl : cooldownSeconds };
        }
        const count = Number(await redis.incr(dayKey));
        if (count === 1) await redis.expire(dayKey, 86400);
        if (count > dailyLimit) {
          await redis.del(cooldownKey);
          const ttl = Number(await redis.ttl(dayKey));
          if (!(ttl > 0)) await redis.expire(dayKey, 86400);
          return { allowed: false, retryAfterSeconds: ttl > 0 ? ttl : 86400 };
        }
        return { allowed: true };
      } catch (error) {
        warn(`[otp-throttle] Redis erişilemedi, kısıt atlandı: ${error?.message}`);
        return { allowed: true };
      }
    },
  };
}

/** IPv4 için /24, IPv6 için /64 ön eki; tanınmayan değer olduğu gibi döner. */
export function ipPrefix(ip) {
  const value = String(ip || "unknown");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return value.split(".").slice(0, 3).join(".") + ".0/24";
  if (value.includes(":")) return value.split(":").slice(0, 4).join(":") + "::/64";
  return value;
}

export const signupIpPrefixLimit = (env = process.env) => num(env.SIGNUP_IP24_HOURLY_LIMIT, 10);

/** 429 yanıtı, mevcut hız sınırı biçimiyle (rate-limit.js). */
export function sendThrottled(res, retryAfterSeconds) {
  res.set("Retry-After", String(retryAfterSeconds));
  return res.status(429).json({ status: "Too many requests", code: "RATE_LIMITED", retryAfterSeconds });
}

/** Aynı /24'ten 24 saatte en fazla bu kadar ücretsiz plan talebi (FREE_PLAN_IP24_DAILY_LIMIT). */
export const freePlanIpPrefixLimit = (env = process.env) => num(env.FREE_PLAN_IP24_DAILY_LIMIT, 5);

export const newsletterIpPrefixLimit = (env = process.env) => num(env.NEWSLETTER_IP24_HOURLY_LIMIT, 3);

/** Adres başına 24 saatte tek onay postası. true: gönderilebilir. Redis çökerse açık geçer (kayıt başına kota ayrıca var). */
export async function reserveNewsletterConfirmOnce(redis, email, { warn = console.warn } = {}) {
  try {
    return Boolean(await redis.set(`newsletter-confirm-once:v1:${hash(email)}`, "1", { EX: 86400, NX: true }));
  } catch (error) {
    warn(`[newsletter] günlük onay kısıtı atlandı: ${error?.message}`);
    return true;
  }
}

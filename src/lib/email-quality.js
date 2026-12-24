// STUB: abuse-detection logic is not part of the source-available release. It detects nothing and allows everything.
// Only the non-abuse suppression (suspended or unverified recipients) is kept.
/** Herkese açık posta sağlayıcıları: aynı alan adından çok kayıt NORMALDİR, toplu-alan adı korumasına girmez. */
export const PUBLIC_WEBMAIL_DOMAINS = Object.freeze([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "mac.com", "privaterelay.appleid.com", "yandex.com", "yandex.ru", "mail.ru", "proton.me",
  "protonmail.com", "pm.me", "tutanota.com", "tuta.com", "tutamail.com", "simplelogin.com", "simplelogin.co", "aleeas.com",
  "duck.com", "fastmail.com", "fastmail.fm", "zoho.com", "zohomail.com", "gmx.com", "gmx.de", "gmx.net", "web.de",
  "qq.com", "126.com", "163.com", "foxmail.com", "sina.com", "aol.com", "hey.com", "mailfence.com", "posteo.de",
  "mail.com", "yahoo.com.tr", "hotmail.com.tr", "outlook.com.tr", "windowslive.com", "t-online.de", "orange.fr", "free.fr",
]);

const PUBLIC_SET = new Set(PUBLIC_WEBMAIL_DOMAINS);

export const emailDomain = (email) => {
  const value = String(email ?? "").trim().toLowerCase();
  const at = value.lastIndexOf("@");
  return at < 0 ? "" : value.slice(at + 1);
};

export const isPublicWebmailDomain = (domain) => PUBLIC_SET.has(String(domain ?? "").trim().toLowerCase());

export const signupBulkDomainLimit = () => Infinity;
export const SIGNUP_BULK_DOMAIN_DAYS = 7;
export const isBulkSignupDomain = async () => false;

/** Pazarlama/duyuru/upsell türleri. OTP, şifre sıfırlama, güvenlik/giriş uyarısı, fatura ve askı bildirimi BURADA DEĞİLDİR. */
export const MARKETING_MAIL_KINDS = Object.freeze([
  "weekly_app_digest",
  "newsletter", "freemium_upsell", "resource_limit", "upgrade_offer", "upgrade_offer_followup",
  "onboarding_nudge", "first_deploy_review", "referral_invite_prompt", "user_milestone", "trial_end_value",
]);

export async function marketingBlockReason(to, { db } = {}) {
  if (!emailDomain(to) || !db) return null;
  try {
    const [row] = await db`SELECT * FROM mail_recipient_risk(${String(to).trim().toLowerCase()}, ${[...PUBLIC_WEBMAIL_DOMAINS]}::text[], ${SIGNUP_BULK_DOMAIN_DAYS})`;
    if (row?.user_status === "SUSPENDED" || row?.user_status === "BANNED") return "suspended";
    if (row?.user_found && row.email_verified === false) return "unverified";
  } catch { return null; }
  return null;
}

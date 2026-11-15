/**
 * Şirket içi, sade kurulum anahtarı. Bu bayrak yalnızca sunucuda güvenlik
 * kararları için kullanılır; paneldeki görünürlük ayarına güvenilmez.
 */
export const internalMode = () => process.env.INTERNAL_MODE === "true";

export const internalAllowedEmailDomain = () => String(process.env.INTERNAL_ALLOWED_EMAIL_DOMAIN || "acme.example")
  .trim()
  .toLowerCase()
  .replace(/^@/, "") || "acme.example";

export function isInternalEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  return normalized.endsWith(`@${internalAllowedEmailDomain()}`);
}

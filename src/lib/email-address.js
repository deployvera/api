/**
 * Registration accepts the practical dot-atom form used by normal mailbox
 * providers. Quoted local parts are legal in RFC 5322, but SES/Gmail delivery
 * and almost every consumer signup flow handle them inconsistently. DeployVera
 * deliberately rejects those edge forms before an account or bounce is made.
 */
export function normalizeEmailAddress(rawEmail) {
  return typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
}

export function isPracticalEmailAddress(rawEmail) {
  const email = normalizeEmailAddress(rawEmail);
  if (!email || email.length > 254 || /[\s"'<>(),;:\\[\]\\]/.test(email)) return false;

  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return false;
  }
  if (!/^[a-z0-9.!#$%&*+/=?^_`{|}~-]+$/i.test(local)) return false;
  if (domain.length > 253 || domain.startsWith(".") || domain.endsWith(".")) return false;

  const labels = domain.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => (
    label.length > 0 &&
    label.length <= 63 &&
    !label.startsWith("-") &&
    !label.endsWith("-") &&
    /^[a-z0-9-]+$/i.test(label)
  ));
}

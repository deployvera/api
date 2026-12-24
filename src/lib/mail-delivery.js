import { normalizedRecipient, recipientHash } from "./ses-feedback.js";

export function smtpDeliverySettings(env = process.env) {
  const configurationSet = String(env.SES_CONFIGURATION_SET || "").trim();
  if (configurationSet && !/^[A-Za-z0-9_-]{1,64}$/.test(configurationSet)) throw new Error("SES_CONFIGURATION_SET_INVALID");
  const rateLimit = Number(env.SMTP_RATE_LIMIT_PER_SECOND || 5);
  if (!Number.isInteger(rateLimit) || rateLimit < 1 || rateLimit > 100) throw new Error("SMTP_RATE_LIMIT_PER_SECOND_INVALID");
  const suppressionFlag = String(env.MAIL_SUPPRESSION_ENABLED || "false").trim();
  if (!["true", "false"].includes(suppressionFlag)) throw new Error("MAIL_SUPPRESSION_ENABLED_INVALID");
  return { configurationSet, rateLimit, suppressionEnabled: suppressionFlag === "true" };
}

export function createGuardedSmtpSender({ getTransporter, isSuppressed, configurationSet = "" }) {
  return async (options) => {
    // Every current mailer call has one plain recipient. Reject bypasses through
    // cc/bcc or an alternate SMTP envelope if a future caller adds them.
    if (options.cc || options.bcc || options.envelope) throw new Error("MAIL_SINGLE_RECIPIENT_REQUIRED");
    const to = normalizedRecipient(options.to);
    if (await isSuppressed(recipientHash(to))) {
      const error = new Error("MAIL_RECIPIENT_SUPPRESSED");
      error.code = "MAIL_RECIPIENT_SUPPRESSED";
      throw error;
    }
    // A failed database check propagates: do not silently bypass suppression.
    return getTransporter().sendMail({
      ...options, to,
      ...(configurationSet ? { headers: { ...options.headers, "X-SES-CONFIGURATION-SET": configurationSet } } : {}),
    });
  };
}

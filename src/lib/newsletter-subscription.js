import { confirmUrl, normalizeEmail, verifyConfirmToken } from "./newsletter-content.js";

/**
 * Subscription writes for the double opt-in flow. `db` is a postgres.js sql
 * handle or transaction. A row is never promoted to ACTIVE here except through
 * confirm/activate, and an already ACTIVE row is never downgraded.
 */
export async function upsertPendingSubscriber(db, { email, lang, source }) {
  const [row] = await db`
    INSERT INTO newsletter_subscribers (email, language, status, consent_source, consented_at)
    VALUES (${normalizeEmail(email)}, ${lang}, 'PENDING', ${source}, NOW())
    ON CONFLICT (email) DO UPDATE SET
      language = EXCLUDED.language,
      status = CASE WHEN newsletter_subscribers.status = 'ACTIVE' THEN 'ACTIVE' ELSE 'PENDING' END,
      consent_source = CASE WHEN newsletter_subscribers.status = 'ACTIVE' THEN newsletter_subscribers.consent_source ELSE EXCLUDED.consent_source END,
      consented_at = CASE WHEN newsletter_subscribers.status = 'ACTIVE' THEN newsletter_subscribers.consented_at ELSE EXCLUDED.consented_at END,
      unsubscribed_at = NULL,
      updated_at = NOW()
    RETURNING status`;
  return row.status;
}

/** Owner clicked the confirmation link: PENDING -> ACTIVE. Returns true when the row is ACTIVE afterwards. */
export async function confirmSubscriber(db, email) {
  const address = normalizeEmail(email);
  const updated = await db`
    UPDATE newsletter_subscribers
    SET status = 'ACTIVE', confirmed_at = NOW(), updated_at = NOW()
    WHERE lower(email) = ${address} AND status = 'PENDING' RETURNING id`;
  if (updated.length) return true;
  const [row] = await db`SELECT status FROM newsletter_subscribers WHERE lower(email) = ${address}`;
  return row?.status === "ACTIVE";
}

/** OTP proved mailbox ownership: activate the opt-in given on the registration form. */
export async function activateRegistrationSubscriber(db, email) {
  await db`
    UPDATE newsletter_subscribers
    SET status = 'ACTIVE', confirmed_at = NOW(), updated_at = NOW()
    WHERE lower(email) = ${normalizeEmail(email)} AND status = 'PENDING' AND consent_source = 'REGISTRATION'`;
}

export const sqlStore = (db) => ({
  upsertPending: (input) => upsertPendingSubscriber(db, input),
  confirm: (email) => confirmSubscriber(db, email),
});

/**
 * Footer subscription + confirmation. Dependencies are injected so the flow is
 * testable without Redis/SMTP/Postgres. The caller always answers 202, so
 * nothing here may leak whether an address was new, pending or already active.
 */
export function createSubscriptionService({ store, reserveMail, sendConfirmMail, onMailFailure, secret, confirmBaseUrl, now = Date.now }) {
  return {
    async subscribe({ email, lang, ip }) {
      const address = normalizeEmail(email);
      const status = await store.upsertPending({ email: address, lang, source: "FOOTER" });
      if (status !== "PENDING") return { mailed: false };
      const gate = await reserveMail(address, ip);
      if (!gate.allowed) return { mailed: false, reason: gate.reason };
      const link = confirmUrl(confirmBaseUrl, address, secret, now());
      // Not awaited: response time must not reveal SMTP work, and a mail failure
      // must not turn into a different HTTP answer.
      const fail = (error) => onMailFailure?.(address, error);
      try { Promise.resolve(sendConfirmMail({ to: address, lang, link })).catch(fail); } catch (error) { fail(error); }
      return { mailed: true };
    },
    async confirm({ email, token }) {
      const address = normalizeEmail(email);
      if (!address || !verifyConfirmToken(address, token, secret, now())) return { ok: false };
      return { ok: await store.confirm(address) };
    },
  };
}

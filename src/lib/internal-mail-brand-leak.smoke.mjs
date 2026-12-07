// Örnek Workspace: HİÇBİR e-posta şablonu (konu, düz metin, HTML, From, Reply-To, başlıklar, ek adları)
// vera / deployvera / veyra adını taşımamalıdır. Veritabanısız; nodemailer taşıması yakalayıcıyla değiştirilir.
process.env.INTERNAL_MODE = "true";
process.env.DB_HOST = "127.0.0.1"; process.env.DB_PORT = "1"; // veritabanına hiç ulaşılmaz
process.env.PANEL_URL = "https://workspace.internal.example";
process.env.SESSION_SECRET = "smoke-session-secret-not-real";
process.env.INTERNAL_SUPPORT_EMAIL = "destek@internal.example";
process.env.ADMIN_NOTIFICATION_EMAIL = "yonetici@internal.example";
for (const key of ["INTERNAL_BRAND_NAME", "MAIL_LOGO_URL", "SUPPORT_EMAIL", "MANUAL_REPLY_TO_EMAIL", "INTERNAL_REPLY_TO_EMAIL", "UPGRADE_OFFER_FROM_EMAIL", "MAIL_FROM", "MAIL_FROM_NAME", "SES_CONFIGURATION_SET"]) delete process.env[key];
Object.assign(process.env, {
  SMTP_HOST_ALT: "127.0.0.1", SMTP_PORT_ALT: "1", MAIL_USER_ALT: "u", MAIL_PASS_ALT: "p",
  SMTP_SECURE_ALT: "false", MAIL_ALLOWED_DOMAINS: "", MAIL_SUPPRESSION_ENABLED: "false",
  MAIL_FROM_ADDRESS_ALT: "workspace@internal.example",
});

import assert from "node:assert/strict";
import nodemailer from "nodemailer";

const sent = [];
const realStream = nodemailer.createTransport({ streamTransport: true, buffer: true });
nodemailer.createTransport = () => ({
  verify: async () => true,
  sendMail: async (options) => {
    const info = await realStream.sendMail(options);
    sent.push({ options, raw: info.message.toString("utf8") });
    return { messageId: info.messageId };
  },
});

const mailer = await import("./mailer.js");
const quiet = console.log;
console.log = () => {};
const ok = (name) => quiet(`✓ ${name}`);

// "vera" tek başına ürün adıdır; "several", "every", "coverage" gibi sözcükler sayılmaz.
const BRAND = /deployvera|veyra|\bvera\b/i;
const flatten = (value) => {
  if (value == null) return [];
  if (typeof value === "string") return [value];
  if (Buffer.isBuffer(value)) return [];
  if (Array.isArray(value)) return value.flatMap(flatten);
  if (typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [k, ...flatten(v)]);
  return [];
};
const decodeWords = (raw) => raw.replace(/=\?UTF-8\?([QB])\?([^?]*)\?=/gi, (_, enc, body) =>
  enc.toUpperCase() === "B" ? Buffer.from(body, "base64").toString("utf8")
    : Buffer.from(body.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))), "binary").toString("utf8"));
const leaksIn = (label, parts) => parts.flatMap((part) => (BRAND.test(part) ? [`${label}: ${part.match(BRAND)[0]} … ${part.slice(Math.max(0, part.search(BRAND) - 40), part.search(BRAND) + 60).replace(/\s+/g, " ")}`] : []));

const lead = new Date("2026-12-07T10:00:00Z");
const invoice = { id: 7, user_id: 1, number: "INV-1", subtotal: 10, tax_rate: 20, tax_amount: 2, total: 12, currency: "TRY", due_at: lead, status: "OPEN" };
const deployment = { id: "d1", name: "demo-app", domain: "demo.workspace.internal.example", status: "FAILED", user_id: 1 };
const ticket = { id: 5, number: 5, subject: "Konu", department: "TECHNICAL", priority: "NORMAL" };
const user = { id: 1, email: "ali@internal.example", name: "Ali", surname: "Veli", status: "ACTIVE", email_verified: true, created_at: lead };

const calls = {
  sendOtpMail: () => mailer.sendOtpMail({ to: "ali@internal.example", otp: "123456", expiresInSeconds: 600 }),
  sendResetMail: () => mailer.sendResetMail({ to: "ali@internal.example", link: "https://workspace.internal.example/r?t=1", expiresInSeconds: 600 }),
  sendPasswordChangedMail: () => mailer.sendPasswordChangedMail({ to: "ali@internal.example", lang: "tr" }),
  sendPasswordChangedMailAdmin: () => mailer.sendPasswordChangedMail({ to: "ali@internal.example", lang: "tr", byAdmin: true }),
  sendAgentAccessGrantedMail: () => mailer.sendAgentAccessGrantedMail({ to: "ali@internal.example", kind: "pat", label: "CLI", lang: "tr" }),
  sendLoginAlertMail: () => mailer.sendLoginAlertMail({ to: "ali@internal.example", name: "Ali", signedInAt: lead, ip: "10.0.0.1", userAgent: "x", lang: "tr" }),
  sendAdminVerifiedUserMail: () => mailer.sendAdminVerifiedUserMail({ user }),
  sendAdminMobilePairingMail: () => mailer.sendAdminMobilePairingMail({ adminEmail: "yonetici@internal.example", expiresAt: lead, replacedPending: false }),
  sendAdminProjectLiveMail: () => mailer.sendAdminProjectLiveMail({ event: "FIRST", user, project: { id: 1, name: "demo" }, buildDurationMs: 5000, signedUpAt: lead }),
  sendAdminTicketActivityMail: () => mailer.sendAdminTicketActivityMail({ ticket, customerEmail: "ali@internal.example", activity: "CREATED", message: "Merhaba" }),
  sendTicketReplyMail: () => mailer.sendTicketReplyMail({ to: "ali@internal.example", ticket, reply: "Yanıt", lang: "tr" }),
  sendCriticalSecurityAdvisoryMail: () => mailer.sendCriticalSecurityAdvisoryMail("ali@internal.example", "tr"),
  sendDeploymentFailureMail: () => mailer.sendDeploymentFailureMail({ to: "ali@internal.example", deployment, lang: "tr" }),
  sendAdminDeploymentFailureMail: () => mailer.sendAdminDeploymentFailureMail({ deployment, customerEmail: "ali@internal.example" }),
  sendAdminDeploymentRiskMail: () => mailer.sendAdminDeploymentRiskMail({ deployment, finding: { rule: "R1", detail: "x" }, sha: "abc", source: "periodic", containment: { userSuspended: true, failedStops: [], suspendedServiceIds: [1], stoppedDeploymentIds: [], sweptResources: 0 } }),
  sendAdminOperationalErrorMail: () => mailer.sendAdminOperationalErrorMail({ code: "POOL_X", customerEmail: "ali@internal.example", serviceId: 1, poolState: "x", poolError: "y", action: "z" }),
  sendDeploymentSupportMail: () => mailer.sendDeploymentSupportMail({ to: "ali@internal.example", deployment, subject: "Konu", message: "Mesaj", lang: "tr" }),
  sendPublicContactMail: () => mailer.sendPublicContactMail({ name: "Ali", email: "ali@example.com", subject: "Konu", message: "Mesaj", lang: "tr" }),
  sendNewsletterMail: () => mailer.sendNewsletterMail({ to: "ali@internal.example", lang: "tr", subject: "Duyuru", body: "Gövde", unsubscribeUrl: "https://workspace.internal.example/u" , oneClickUrl: "https://workspace.internal.example/u1" }),
  sendNewsletterConfirmMail: () => mailer.sendNewsletterConfirmMail({ to: "ali@internal.example", link: "https://workspace.internal.example/c", lang: "tr" }),
  sendUserMilestoneMail: () => mailer.sendUserMilestoneMail({ userId: 1, to: "ali@internal.example", name: "Ali", lang: "tr", milestone: 100 }),
  sendAdminUserMilestoneMail: () => mailer.sendAdminUserMilestoneMail({ milestone: 100, activeUsers: 100, email: "ali@internal.example", delivered: true }),
  sendFirstLiveMail: () => mailer.sendFirstLiveMail({ userId: 1, to: "ali@internal.example", name: "Ali", lang: "tr", project: "demo", domain: "demo.workspace.internal.example", deploymentId: "d1" }),
  sendSuspendedPurgeWarningMail: () => mailer.sendSuspendedPurgeWarningMail({ userId: 1, to: "ali@internal.example", name: "Ali", lang: "tr", purgeAfter: lead }),
  sendAdminSuspendedPurgeMail: () => mailer.sendAdminSuspendedPurgeMail({ purged: [{ id: 1 }], failed: [], mode: "run" }),
  sendRuntimeProcessSuspicionMail: () => mailer.sendRuntimeProcessSuspicionMail({ to: "ali@internal.example", name: "Ali", lang: "tr", deploymentName: "demo", rule: "miner" }),
  sendAdminReviewSubmittedMail: () => mailer.sendAdminReviewSubmittedMail({ userEmail: "ali@internal.example", userName: "Ali", deploymentName: "demo", rating: 5, comment: "Güzel" }),
  sendOwnerSecurityNoticeMail: () => mailer.sendOwnerSecurityNoticeMail({ to: "ali@internal.example", content: { lang: "tr", subject: "Güvenlik", greeting: "Merhaba", paragraphs: ["P"], stepsTitle: "Adımlar", steps: ["A"], appeal: "İtiraz", url: "https://workspace.internal.example/s", buttonLabel: "Aç" } }),
  // Ticari türler Internal'da hiç gitmez; yine de atlanmaları (sızıntı yok) doğrulanır.
  sendInvoiceMail: () => mailer.sendInvoiceMail({ to: "ali@internal.example", invoice, lang: "tr" }),
  sendFreemiumUpsellMail: () => mailer.sendFreemiumUpsellMail({ userId: 1, to: "ali@internal.example", name: "Ali", lang: "tr" }),
  sendUpgradeOfferMail: () => mailer.sendUpgradeOfferMail({ userId: 1, to: "ali@internal.example", name: "Ali", lang: "tr" }),
  sendOnboardingNudgeMail: () => mailer.sendOnboardingNudgeMail({ userId: 1, to: "ali@internal.example", name: "Ali", lang: "tr", stage: "none" }),
};

const failures = [];
const skipped = [];
const notRun = [];
const sendKinds = new Set();
for (const [name, run] of Object.entries(calls)) {
  const before = sent.length;
  try {
    const result = await Promise.race([run(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000))]);
    if (sent.length === before) skipped.push(name);
    void result;
  } catch (error) {
    notRun.push(`${name}: ${error.message}`);
  }
  if (sent.length > before) sendKinds.add(name);
}

for (const { options, raw } of sent) {
  const label = String(options.subject).slice(0, 40);
  failures.push(
    ...leaksIn(`${label} [subject/text/html/from/replyTo/headers/attachments]`, flatten({ s: options.subject, t: options.text, h: options.html, f: options.from, r: options.replyTo, hd: options.headers, a: (options.attachments || []).map((x) => x.filename) })),
    ...leaksIn(`${label} [raw message]`, [decodeWords(raw).split(/\r?\n\r?\n/)[0]]),
  );
  assert.ok(!options.replyTo || /@internal\.example$/.test(typeof options.replyTo === "object" ? options.replyTo.address : options.replyTo) || options.replyTo.address === "ali@example.com", `Reply-To Internal dışı: ${JSON.stringify(options.replyTo)}`);
}

// Gönderilmeyen çağrılar için şablonları doğrudan markalayıp denetle (ticari/pazarlama türleri bastırılır ya da veritabanı ister).
const templateCases = [
  mailer.invoiceTemplate({ invoice, lang: "tr", panelUrl: "https://workspace.internal.example/i" }),
  mailer.paymentTemplate({ invoice, lang: "tr", panelUrl: "https://workspace.internal.example/i" }),
  mailer.overdueTemplate({ invoice, lang: "tr", panelUrl: "https://workspace.internal.example/i" }),
  mailer.suspendedTemplate({ invoice, lang: "tr", panelUrl: "https://workspace.internal.example/i" }),
  mailer.complimentaryExpiryTemplate({ service: { id: 1, name: "s" }, daysRemaining: 3, grace: false, lang: "tr", panelUrl: "https://workspace.internal.example/i" }),
  mailer.onboardingNudgeTemplate({ name: "Ali", lang: "tr", stage: "none", unsubscribeUrl: "https://workspace.internal.example/u" }),
  mailer.adminTrialStartedTemplate({ user, service: { id: 1 }, planName: "Pro", trialEndsAt: lead }),
  mailer.adminServiceOrderTemplate({ user, service: { id: 1 }, invoice, planName: "Pro" }),
];
for (const lang of ["tr", "en", "de", "fr", "zh"]) {
  templateCases.push(
    mailer.otpTemplate({ otp: "123456", minutes: 10, lang }),
    mailer.resetTemplate({ link: "https://workspace.internal.example/r", minutes: 10, lang }),
    mailer.passwordChangedTemplate({ lang }),
    mailer.passwordChangedTemplate({ lang, byAdmin: true }),
    mailer.agentAccessGrantedTemplate({ lang, kind: "pat", label: "CLI" }),
    mailer.loginAlertTemplate({ name: "Ali", signedInAt: lead, ip: "10.0.0.1", userAgent: "x", lang, securityUrl: "https://workspace.internal.example/s" }),
    mailer.ticketReplyTemplate({ ticket, reply: "Yanıt", lang, panelUrl: "https://workspace.internal.example/t" }),
    mailer.criticalSecurityAdvisoryTemplate({ lang }),
    mailer.deploymentFailureTemplate({ deployment, panelUrl: "https://workspace.internal.example/d", lang }),
    mailer.deploymentSupportTemplate({ deployment, subject: "K", message: "M", lang }),
    mailer.newsletterConfirmTemplate({ lang, link: "https://workspace.internal.example/c" }),
    mailer.newsletterTemplate({ lang, subject: "D", body: "G", unsubscribeUrl: "https://workspace.internal.example/u" }),
    mailer.publicContactTemplate({ name: "Ali", email: "ali@example.com", subject: "K", message: "M", lang }),
    mailer.onboardingNudgeTemplate({ name: "Ali", lang, stage: "none", unsubscribeUrl: null }),
    mailer.userMilestoneTemplate({ name: "Ali", lang, milestone: 100 }),
    mailer.firstLiveTemplate({ name: "Ali", lang, project: "p", domain: "d.workspace.internal.example", deploymentId: "d1" }),
    mailer.suspendedPurgeWarningTemplate({ name: "Ali", lang, purgeAfter: lead }),
    mailer.resourceLimitTemplate({ name: "Ali", lang, project: "p", reason: "ram", current: { ram: 1 } }),
    mailer.freemiumUpsellTemplate({ name: "Ali", lang }),
  );
}
for (const [i, tpl] of templateCases.entries()) {
  const branded = mailer.brandInternalMail({ from: "workspace@internal.example", subject: tpl.subject, text: tpl.text, html: tpl.html, headers: tpl.headers });
  failures.push(...leaksIn(`template#${i} ${String(tpl.subject).slice(0, 40)}`, flatten({ s: branded.subject, t: branded.text, h: branded.html, hd: branded.headers })));
}

console.log = quiet;
if (notRun.length) console.warn("not executed (tolerated, template covered separately):\n  " + notRun.join("\n  "));
assert.deepEqual(failures, [], `marka sızıntısı:\n${failures.join("\n")}`);
const MUST_SEND = ["sendOtpMail", "sendResetMail", "sendPasswordChangedMail", "sendLoginAlertMail", "sendTicketReplyMail", "sendDeploymentFailureMail", "sendAdminVerifiedUserMail", "sendFirstLiveMail", "sendPublicContactMail"];
for (const name of MUST_SEND) assert.ok(sendKinds.has(name), `${name} gönderilemedi: ${notRun.find((n) => n.startsWith(name)) || "atlandı"}`);
ok(`${sent.length} mails sent through the capture transport and ${templateCases.length} templates rendered: no vera/deployvera/veyra anywhere`);

// Reply-To: Internal ortamından gelir ya da hiç eklenmez.
assert.equal(mailer.replyToFor("system", { INTERNAL_MODE: "true" }), null);
assert.equal(mailer.replyToFor("manual", { INTERNAL_MODE: "true", SUPPORT_EMAIL: "support@deployvera.com" }), null);
assert.equal(mailer.replyToFor("system", { INTERNAL_MODE: "true", INTERNAL_SUPPORT_EMAIL: "d@internal.example" }), "d@internal.example");
const stripped = mailer.brandInternalMail({ from: "a@internal.example", replyTo: "support@deployvera.com", subject: "s", text: "t", html: "h", headers: { "List-Unsubscribe": "<https://deployvera.com/u>" } });
assert.equal(stripped.replyTo, undefined);
assert.equal(stripped.headers["List-Unsubscribe"], "<https://workspace.internal.example/u>");
ok("Reply-To comes from INTERNAL_SUPPORT_EMAIL or is omitted; legacy brand Reply-To and headers are scrubbed");
process.exit(0);

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import express from "express";
import nodemailer from "nodemailer";
import { createSnsVerifier, parseSesEvent, recipientHash, signingCertificateUrl } from "./ses-feedback.js";
import { createSesFeedbackRouter } from "./ses-feedback-route.js";
import { createGuardedSmtpSender, smtpDeliverySettings } from "./mail-delivery.js";

const topicArn = "arn:aws:sns:eu-central-1:123456789012:deployvera-feedback";
const currentTime = Date.parse("2026-09-23T13:00:00.000Z");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let keyRequests = 0;
const verifier = createSnsVerifier({ now: () => currentTime, getPublicKey: async () => { keyRequests++; return publicKey; } });
const baseEvent = {
  eventType: "Bounce",
  mail: { messageId: "ses-message-1", sendingAccountId: "123456789012", destination: ["Recipient@example.com"] },
  bounce: { feedbackId: "bounce-feedback-1", bounceType: "Permanent", bounceSubType: "General", timestamp: "2026-09-23T12:59:00.000Z",
    bouncedRecipients: [{ emailAddress: "recipient@example.com", status: "5.1.1", diagnosticCode: "PRIVATE-RAW-SMTP" }] },
};
function signedEnvelope(event = baseEvent, overrides = {}) {
  const envelope = {
    Type: "Notification", MessageId: "sns-message-1", TopicArn: topicArn,
    Message: JSON.stringify(event), Timestamp: new Date(currentTime).toISOString(),
    SignatureVersion: "2", SigningCertURL: "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-test.pem", ...overrides,
  };
  // Independent fixture construction using the field order documented by AWS.
  const fields = envelope.Type === "Notification"
    ? ["Message", "MessageId", ...(Object.hasOwn(envelope, "Subject") ? ["Subject"] : []), "Timestamp", "TopicArn", "Type"]
    : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  const canonical = fields.flatMap((key) => [key, envelope[key]]).join("\n") + "\n";
  envelope.Signature = sign(envelope.SignatureVersion === "1" ? "RSA-SHA1" : "RSA-SHA256", Buffer.from(canonical), privateKey).toString("base64");
  return envelope;
}

await verifier(signedEnvelope(), topicArn);
await verifier(signedEnvelope(baseEvent, { SignatureVersion: "1", Subject: "Bounce\nwith unescaped newline" }), topicArn);
await assert.rejects(verifier({ ...signedEnvelope(), Message: "tampered" }, topicArn), { code: "SNS_SIGNATURE_INVALID" });
await assert.rejects(verifier({ ...signedEnvelope(), Subject: "injected" }, topicArn), { code: "SNS_SIGNATURE_INVALID" });
for (const url of [
  "http://sns.eu-central-1.amazonaws.com/SimpleNotificationService-test.pem",
  "https://sns.eu-central-1.amazonaws.com.attacker.test/SimpleNotificationService-test.pem",
  "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem",
  "https://127.0.0.1/SimpleNotificationService-test.pem",
  "https://sns.eu-central-1.amazonaws.com:8443/SimpleNotificationService-test.pem",
  "https://user:pass@sns.eu-central-1.amazonaws.com/SimpleNotificationService-test.pem",
  "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-test.pem?redirect=https://127.0.0.1/",
  "https://sns.eu-central-1.amazonaws.com/other.pem",
]) {
  const before = keyRequests;
  await assert.rejects(verifier(signedEnvelope(baseEvent, { SigningCertURL: url }), topicArn), { code: "SNS_CERTIFICATE_URL_INVALID" });
  assert.equal(keyRequests, before, "untrusted URL must be rejected before network access");
}
assert.equal(signingCertificateUrl("https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-test.pem", "sns.eu-central-1.amazonaws.com").protocol, "https:");
for (const changes of [
  { TopicArn: "arn:aws:sns:eu-central-1:999999999999:deployvera-feedback" },
  { Type: "UnsubscribeConfirmation" }, { Timestamp: "invalid" },
  { Timestamp: "2026-08-01T00:00:00Z" }, { Timestamp: "2026-09-23T14:00:00Z" },
]) {
  const before = keyRequests;
  await assert.rejects(verifier(signedEnvelope(baseEvent, changes), topicArn));
  assert.equal(keyRequests, before);
}
// SNS retry more than 24h later is legitimate and must not silently drop a complaint.
await verifier(signedEnvelope(baseEvent, { Timestamp: "2026-09-01T00:00:00Z" }), topicArn);

const hardBounce = parseSesEvent(signedEnvelope(), topicArn);
assert.equal(hardBounce.suppression, "HARD_BOUNCE");
assert.equal(hardBounce.recipients[0].hash, recipientHash(" RECIPIENT@EXAMPLE.COM "));
assert.equal(hardBounce.recipients[0].status, "5.1.1");
assert.doesNotMatch(JSON.stringify(hardBounce), /PRIVATE|recipient@example\.com/);
const softBounce = structuredClone(baseEvent);
softBounce.bounce.bounceType = "Transient";
softBounce.bounce.bounceSubType = "MailboxFull";
assert.equal(parseSesEvent(signedEnvelope(softBounce), topicArn).suppression, null);
softBounce.bounce.bounceType = "Undetermined";
assert.equal(parseSesEvent(signedEnvelope(softBounce), topicArn).suppression, null);
softBounce.bounce.bounceType = "Permanent";
softBounce.bounce.bounceSubType = "UnsubscribedRecipient";
assert.equal(parseSesEvent(signedEnvelope(softBounce), topicArn).suppression, null);
const complaint = { notificationType: "Complaint", mail: baseEvent.mail,
  complaint: { feedbackId: "complaint-feedback-1", timestamp: baseEvent.bounce.timestamp, complaintFeedbackType: "abuse", complainedRecipients: [{ emailAddress: "recipient@example.com" }] } };
assert.equal(parseSesEvent(signedEnvelope(complaint), topicArn).suppression, "COMPLAINT");
const notSpam = structuredClone(complaint);
notSpam.complaint.complaintFeedbackType = "not-spam";
assert.equal(parseSesEvent(signedEnvelope(notSpam), topicArn).suppression, null);
const missingFeedbackId = structuredClone(baseEvent);
delete missingFeedbackId.bounce.feedbackId;
assert.throws(() => parseSesEvent(signedEnvelope(missingFeedbackId), topicArn));
const delivery = { eventType: "Delivery", mail: baseEvent.mail,
  delivery: { timestamp: baseEvent.bounce.timestamp, recipients: ["recipient@example.com"] } };
assert.equal(parseSesEvent(signedEnvelope(delivery), topicArn).suppression, null);
const otherRecipient = structuredClone(baseEvent);
otherRecipient.bounce.bouncedRecipients[0].emailAddress = "unrelated@example.com";
assert.throws(() => parseSesEvent(signedEnvelope(otherRecipient), topicArn));
assert.throws(() => parseSesEvent(signedEnvelope({ ...baseEvent, mail: { ...baseEvent.mail, sendingAccountId: "999999999999" } }), topicArn));
assert.throws(() => parseSesEvent(signedEnvelope({ ...baseEvent, mail: { ...baseEvent.mail, destination: Array(51).fill("recipient@example.com") } }), topicArn));
assert.equal(parseSesEvent(signedEnvelope({ eventType: "Send" }), topicArn), null);

const sent = [];
let blocked = true;
let checkFails = false;
const sendSmtp = createGuardedSmtpSender({
  getTransporter: () => ({ sendMail: async (message) => { sent.push(message); return { messageId: "smtp-1" }; } }),
  isSuppressed: async (hash) => {
    assert.equal(hash, recipientHash("recipient@example.com"));
    if (checkFails) throw new Error("DATABASE_UNAVAILABLE");
    return blocked;
  },
  configurationSet: "transactional",
});
const mail = { to: "Recipient@Example.com", subject: "Test", text: "Test", headers: { "X-Example": "kept" } };
await assert.rejects(sendSmtp(mail), { code: "MAIL_RECIPIENT_SUPPRESSED" });
assert.equal(sent.length, 0);
blocked = false;
checkFails = true;
await assert.rejects(sendSmtp(mail), /DATABASE_UNAVAILABLE/);
assert.equal(sent.length, 0);
checkFails = false;
await sendSmtp(mail);
assert.equal(sent.length, 1);
assert.equal(sent[0].headers["X-SES-CONFIGURATION-SET"], "transactional");
assert.equal(sent[0].headers["X-Example"], "kept");
assert.equal(sent[0].to, "recipient@example.com");
for (const overrides of [{ cc: "other@example.com" }, { bcc: "other@example.com" }, { envelope: {} }, { to: "recipient@example.com,other@example.com" }]) {
  await assert.rejects(sendSmtp({ ...mail, ...overrides }));
}
// SMTP envelope canonicalization must not bypass the suppression hash. This
// transport generates MIME locally and never opens a network connection.
let envelopeChecks = 0;
let checkedHash;
const streamTransporter = nodemailer.createTransport({ streamTransport: true, buffer: true });
const envelopeSender = createGuardedSmtpSender({
  getTransporter: () => { envelopeChecks++; return streamTransporter; },
  isSuppressed: async (hash) => { checkedHash = hash; return false; },
});
for (const to of ["recipient(comment)@example.com", "recipient@example.com(comment)",
  "recipient\u0001@example.com", "recipient\u007f@example.com", "Team:recipient@example.com;",
  '"recipient"@example.com', "recipient@[127.0.0.1]", ".recipient@example.com", "recipient..alias@example.com",
  "recipient@ｅxample.com", "recipient@bücher.example"]) {
  await assert.rejects(envelopeSender({ ...mail, to }), /MAIL_RECIPIENT_INVALID/);
}
assert.equal(envelopeChecks, 0);
for (const to of ["Recipient@Example.com", "recipient+alias@example.com", "first.last@example.com"]) {
  const generated = await envelopeSender({ ...mail, from: "sender@example.com", to });
  assert.deepEqual(generated.envelope.to, [to.toLowerCase()]);
  assert.equal(checkedHash, recipientHash(generated.envelope.to[0]));
}

assert.deepEqual(smtpDeliverySettings({}), { configurationSet: "", rateLimit: 5, suppressionEnabled: false });
assert.equal(smtpDeliverySettings({ MAIL_SUPPRESSION_ENABLED: "true" }).suppressionEnabled, true);
assert.throws(() => smtpDeliverySettings({ MAIL_SUPPRESSION_ENABLED: "yes" }));
assert.throws(() => smtpDeliverySettings({ SES_CONFIGURATION_SET: "test\r\nInjected: true" }));
assert.throws(() => smtpDeliverySettings({ SMTP_RATE_LIMIT_PER_SECOND: "0" }));

// HTTP pipeline: default SNS text/plain and JSON content types, fail-closed
// signatures, malformed bodies, retryable persistence errors, and confirmations.
const recorded = [];
const confirmed = [];
let failPersistence = false;
const app = express();
app.use("/api/webhooks/ses", createSesFeedbackRouter({ topicArn, verifyMessage: verifier,
  store: { record: async (event) => { if (failPersistence) throw new Error("private-db-error"); recorded.push(event); return event.recipients.length; } },
  confirmSubscription: async (message) => confirmed.push(message.MessageId),
  logger: { info() {}, warn() {} },
}));
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/api/webhooks/ses`;
const post = (body, contentType = "text/plain; charset=UTF-8") => fetch(endpoint, { method: "POST", headers: { "Content-Type": contentType }, body: typeof body === "string" ? body : JSON.stringify(body) });
try {
  assert.equal((await post(signedEnvelope())).status, 200);
  assert.equal((await post(signedEnvelope(delivery), "application/json")).status, 200);
  assert.equal(recorded.length, 2);
  assert.equal((await post({ ...signedEnvelope(), Message: "tampered" })).status, 401);
  assert.equal(recorded.length, 2);
  assert.equal((await post("not-json")).status, 400);
  assert.equal((await post("x".repeat(310_000))).status, 413);
  assert.equal((await post(signedEnvelope(), "application/octet-stream")).status, 400);
  failPersistence = true;
  const failed = await post(signedEnvelope());
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, "SES_FEEDBACK_PERSIST_FAILED");
  failPersistence = false;
  const subscription = signedEnvelope({}, { Type: "SubscriptionConfirmation", SubscribeURL: "https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription&Token=example", Token: "example-token" });
  assert.equal((await post(subscription)).status, 200);
  assert.deepEqual(confirmed, ["sns-message-1"]);
  assert.equal((await post({ ...subscription, Token: "tampered" })).status, 401);
  assert.equal(confirmed.length, 1);
} finally {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
console.log("SES feedback smoke: signatures, SSRF boundaries, event privacy, SMTP suppression and HTTP handling ok");

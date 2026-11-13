import { createHash, verify, X509Certificate } from "node:crypto";
import https from "node:https";

const MAX_MESSAGE_BYTES = 262_144;
const MAX_RECIPIENTS = 50; // SES sending limit per message.
const MAX_CERTIFICATES = 16;
const certificates = new Map();
const pendingCertificates = new Map();

export class SesFeedbackError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const reject = (code = "SES_FEEDBACK_INVALID", status = 400) => {
  throw new SesFeedbackError(code, status);
};
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const string = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

export function snsTopic(topicArn) {
  const match = /^arn:(aws|aws-us-gov|aws-cn):sns:([a-z]{2}(?:-[a-z]+)+-\d):([0-9]{12}):([A-Za-z0-9_-]{1,256})$/.exec(topicArn || "");
  if (!match) reject("SES_FEEDBACK_TOPIC_INVALID", 503);
  const [, partition, region, account] = match;
  if ((partition === "aws-cn") !== region.startsWith("cn-") ||
      (partition === "aws-us-gov") !== region.startsWith("us-gov-")) {
    reject("SES_FEEDBACK_TOPIC_INVALID", 503);
  }
  return { region, account, host: `sns.${region}.amazonaws.com${partition === "aws-cn" ? ".cn" : ""}` };
}

export function signingCertificateUrl(value, host) {
  let url;
  try { url = new URL(value); } catch { reject("SNS_CERTIFICATE_URL_INVALID", 401); }
  if (url.protocol !== "https:" || url.hostname !== host || url.port || url.username || url.password ||
      url.search || url.hash || !/^\/SimpleNotificationService-[A-Za-z0-9_-]{1,128}\.pem$/.test(url.pathname)) {
    reject("SNS_CERTIFICATE_URL_INVALID", 401);
  }
  return url;
}

// HTTPS validates the AWS endpoint certificate. Redirects are never followed;
// neither certificate downloads nor confirmation requests can reach other hosts.
function getAwsUrl(url, maxBytes) {
  return new Promise((resolve, rejectPromise) => {
    const request = https.get(url, { timeout: 5_000 }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        rejectPromise(new SesFeedbackError("SNS_AWS_REQUEST_FAILED", 503));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(new SesFeedbackError("SNS_AWS_RESPONSE_TOO_LARGE", 503));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      response.on("error", () => rejectPromise(new SesFeedbackError("SNS_AWS_REQUEST_FAILED", 503)));
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => rejectPromise(new SesFeedbackError("SNS_AWS_REQUEST_FAILED", 503)));
  });
}

async function getSigningKey(url) {
  const key = url.href;
  const now = Date.now();
  const cached = certificates.get(key);
  if (cached?.expiresAt > now) return cached.publicKey;
  if (pendingCertificates.has(key)) return pendingCertificates.get(key);
  if (pendingCertificates.size >= 4) reject("SNS_CERTIFICATE_BUSY", 503);
  const pending = (async () => {
    const pem = await getAwsUrl(url, 32_768);
    let certificate;
    try { certificate = new X509Certificate(pem); } catch { reject("SNS_CERTIFICATE_INVALID", 503); }
    const validUntil = Date.parse(certificate.validTo);
    if (Date.parse(certificate.validFrom) > now || validUntil <= now || certificate.publicKey.asymmetricKeyType !== "rsa") {
      reject("SNS_CERTIFICATE_INVALID", 503);
    }
    if (certificates.size >= MAX_CERTIFICATES) certificates.delete(certificates.keys().next().value);
    certificates.set(key, { publicKey: certificate.publicKey, expiresAt: Math.min(now + 3_600_000, validUntil) });
    return certificate.publicKey;
  })();
  pendingCertificates.set(key, pending);
  try { return await pending; } finally { pendingCertificates.delete(key); }
}

// AWS's fixed canonical field order; JSON is already unescaped by the parser.
// https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-verify-message-signature.html
export function snsStringToSign(message) {
  const fields = message.Type === "Notification"
    ? ["Message", "MessageId", ...(Object.hasOwn(message, "Subject") ? ["Subject"] : []), "Timestamp", "TopicArn", "Type"]
    : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  return fields.map((key) => `${key}\n${message[key]}\n`).join("");
}

export function createSnsVerifier({ getPublicKey = getSigningKey, now = Date.now } = {}) {
  return async (message, topicArn) => {
    const topic = snsTopic(topicArn);
    if (!object(message) || message.TopicArn !== topicArn ||
        !["Notification", "SubscriptionConfirmation"].includes(message.Type)) reject("SNS_MESSAGE_UNTRUSTED", 401);
    for (const [key, max] of Object.entries({ MessageId: 128, Timestamp: 64, Signature: 2048, SigningCertURL: 512 })) {
      if (!string(message[key], max)) reject("SNS_MESSAGE_INVALID", 401);
    }
    if (!string(message.Message, MAX_MESSAGE_BYTES) || Buffer.byteLength(message.Message) > MAX_MESSAGE_BYTES ||
        (Object.hasOwn(message, "Subject") && !string(message.Subject, 1024))) reject("SNS_MESSAGE_INVALID", 401);
    if (!["1", "2"].includes(message.SignatureVersion) || !/^[A-Za-z0-9+/]+={0,2}$/.test(message.Signature)) {
      reject("SNS_SIGNATURE_INVALID", 401);
    }
    const timestamp = Date.parse(message.Timestamp);
    // SNS may retry HTTP deliveries for up to 23 days. Permit retries without
    // admitting indefinite signed-message replay; persistence deduplicates them.
    const maxAge = message.Type === "SubscriptionConfirmation" ? 86_400_000 : 31 * 86_400_000;
    if (!Number.isFinite(timestamp) || timestamp > now() + 300_000 || timestamp < now() - maxAge) {
      reject("SNS_TIMESTAMP_INVALID", 401);
    }
    if (message.Type === "SubscriptionConfirmation" &&
        (!string(message.Token, 2048) || !string(message.SubscribeURL, 4096))) reject("SNS_MESSAGE_INVALID", 401);
    const certificateUrl = signingCertificateUrl(message.SigningCertURL, topic.host);
    const publicKey = await getPublicKey(certificateUrl);
    let valid = false;
    try {
      valid = verify(message.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1",
        Buffer.from(snsStringToSign(message)), publicKey, Buffer.from(message.Signature, "base64"));
    } catch { /* Reject malformed signature/key without exposing cryptographic errors. */ }
    if (!valid) reject("SNS_SIGNATURE_INVALID", 401);
    return topic;
  };
}

export const verifySnsMessage = createSnsVerifier();

export async function confirmSnsSubscription(message, topicArn) {
  const { host } = snsTopic(topicArn);
  // Never fetch the payload's SubscribeURL, even when its signature is valid.
  // Reconstruct only the specific SNS action from the authenticated fields.
  const url = new URL(`https://${host}/`);
  url.searchParams.set("Action", "ConfirmSubscription");
  url.searchParams.set("Version", "2010-03-31");
  url.searchParams.set("TopicArn", topicArn);
  url.searchParams.set("Token", message.Token);
  await getAwsUrl(url, 32_768);
}

export function normalizedRecipient(email) {
  if (typeof email !== "string") reject("MAIL_RECIPIENT_INVALID");
  const normalized = email.trim().toLowerCase();
  // Strict ASCII dot-atom mailbox + DNS name. Nodemailer strips comments and
  // control characters when deriving an SMTP envelope, so accepting them here
  // would check a different hash from the address actually sent to.
  const parts = normalized.split("@");
  const local = parts[0];
  const domain = parts[1];
  if (normalized.length > 254 || parts.length !== 2 || local.length > 64 ||
      !/^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*$/.test(local) ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain || "")) {
    reject("MAIL_RECIPIENT_INVALID");
  }
  return normalized;
}

export const recipientHash = (email) => createHash("sha256").update(normalizedRecipient(email)).digest("hex");

export function parseSesEvent(message, topicArn) {
  let event;
  try { event = JSON.parse(message.Message); } catch { reject(); }
  if (!object(event)) reject();
  const eventType = event.eventType ?? event.notificationType;
  if (typeof eventType !== "string") reject();
  // Other configuration-set events can share this topic; don't retry forever.
  if (!["Bounce", "Complaint", "Delivery"].includes(eventType)) return null;
  const { account } = snsTopic(topicArn);
  if (!object(event.mail) || !string(event.mail.messageId, 256) || event.mail.sendingAccountId !== account) reject();
  const detail = event[eventType.toLowerCase()];
  if (!object(detail)) reject();
  const happenedAt = new Date(detail.timestamp);
  if (!string(detail.timestamp, 64) || !Number.isFinite(happenedAt.getTime())) reject();
  if (!Array.isArray(event.mail.destination) || event.mail.destination.length > MAX_RECIPIENTS) reject();
  const destinations = new Set(event.mail.destination.map(normalizedRecipient));
  const rawRecipients = eventType === "Bounce" ? detail.bouncedRecipients
    : eventType === "Complaint" ? detail.complainedRecipients : detail.recipients;
  // Some bounces cannot identify a recipient (Permanent/NoEmail). Record no
  // suppression rather than guessing from the original destination list.
  if (!Array.isArray(rawRecipients) || rawRecipients.length > MAX_RECIPIENTS) reject();
  if (eventType === "Bounce" && !["Permanent", "Transient", "Undetermined"].includes(detail.bounceType)) reject();
  const recipients = new Map();
  for (const recipient of rawRecipients) {
    const email = normalizedRecipient(eventType === "Delivery" ? recipient : recipient?.emailAddress);
    if (!destinations.has(email)) reject();
    const hash = recipientHash(email);
    recipients.set(hash, {
      hash,
      // Store only a structured status, never diagnosticCode (may include PII).
      status: /^[245]\.\d{1,3}\.\d{1,3}$/.test(recipient?.status || "") ? recipient.status : null,
    });
  }
  const feedbackId = eventType === "Delivery" ? "" : detail.feedbackId;
  if (eventType !== "Delivery" && !string(feedbackId, 256)) reject();
  const bounceType = eventType === "Bounce" ? detail.bounceType : null;
  const subtype = eventType === "Bounce" ? detail.bounceSubType : eventType === "Complaint" ? detail.complaintFeedbackType : null;
  // List-management unsubscribe events are not invalid-address bounces and
  // must not prevent essential transactional mail. They need campaign consent
  // handling when campaigns are introduced. A not-spam complaint is positive
  // feedback: record it without creating or removing any suppression.
  const suppression = eventType === "Complaint" && detail.complaintFeedbackType !== "not-spam" ? "COMPLAINT"
    : bounceType === "Permanent" && detail.bounceSubType !== "UnsubscribedRecipient" ? "HARD_BOUNCE" : null;
  return {
    eventType, sesMessageId: event.mail.messageId, snsMessageId: message.MessageId, feedbackId,
    happenedAt: happenedAt.toISOString(), bounceType,
    subtype: typeof subtype === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(subtype) ? subtype : null,
    suppression, recipients: [...recipients.values()],
  };
}

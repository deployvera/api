import assert from "node:assert/strict";
import { copyFor, unsubscribeToken, unsubscribeUrl, validateCampaignContent, verifyUnsubscribeToken } from "./newsletter-content.js";
import { newsletterTemplate } from "./mailer.js";

const secret = "test-secret";
const token = unsubscribeToken("User@Example.com", secret);
assert.equal(verifyUnsubscribeToken("user@example.com ", token, secret), true, "token ignores case/whitespace");
assert.equal(verifyUnsubscribeToken("other@example.com", token, secret), false);
assert.equal(verifyUnsubscribeToken("user@example.com", token, "another-secret"), false);
assert.equal(verifyUnsubscribeToken("user@example.com", "", secret), false);
assert.throws(() => unsubscribeToken("a@b.co", ""));
assert.match(unsubscribeUrl("https://deployvera.com/", "a@b.co", secret), /^https:\/\/deployvera\.com\/unsubscribe\?e=a%40b\.co&t=/);

const ok = validateCampaignContent({ kind: "NOTICE", subjects: { tr: "Merhaba", en: "Hello", de: "Hallo" }, bodies: { tr: "a", en: "b", de: "c" } });
assert.equal(ok.ok, true);
assert.equal(validateCampaignContent({ kind: "NOTICE", subjects: { tr: "x" }, bodies: { tr: "x" } }).code, "TR_EN_REQUIRED");
assert.equal(validateCampaignContent({ kind: "NOTICE", subjects: { tr: "x", en: "y", fr: "z" }, bodies: { tr: "x", en: "y" } }).code, "SUBJECT_BODY_MISMATCH");
assert.equal(validateCampaignContent({ kind: "SPAM", subjects: {}, bodies: {} }).code, "INVALID_KIND");
assert.equal(validateCampaignContent({ kind: "NOTICE", subjects: { tr: "a\nBcc: x", en: "y" }, bodies: { tr: "x", en: "y" } }).code, "INVALID_SUBJECT");

assert.equal(copyFor("de", ok.subjects, ok.bodies).lang, "de");
assert.equal(copyFor("zh", ok.subjects, ok.bodies).lang, "en", "missing language falls back to English");
assert.equal(copyFor("fr", { tr: "a" }, { tr: "b" }).lang, "tr");

const mail = newsletterTemplate({ lang: "de", subject: "<b>Hi</b>", body: "Zeile 1\n\nZeile <script>", unsubscribeUrl: "https://x.test/unsubscribe?e=a&t=b" });
assert.ok(!mail.html.includes("<script>") && !mail.html.includes("<b>Hi"), "HTML is escaped");
assert.ok(mail.html.includes("abbestellen") && mail.text.includes("https://x.test/unsubscribe"), "localized unsubscribe in html and text");
console.log("✓ Newsletter tokens, content validation, language fallback and escaping pass");

// Örnek Workspace e-postaları: gönderen adı, marka tekrarı ve dil. Veritabanısız.
process.env.INTERNAL_MODE = "true";
process.env.PANEL_URL = "https://workspace.internal.example";
delete process.env.INTERNAL_BRAND_NAME;
delete process.env.MAIL_LOGO_URL;
Object.assign(process.env, {
  SMTP_HOST_ALT: "127.0.0.1", SMTP_PORT_ALT: "1", MAIL_USER_ALT: "u", MAIL_PASS_ALT: "p",
  SMTP_SECURE_ALT: "false", MAIL_ALLOWED_DOMAINS: "",
  MAIL_FROM_ADDRESS_ALT: "Remote Internal <workspace@acme.example>", MAIL_FROM_NAME_ALT: "Remote Internal",
});

import assert from "node:assert/strict";
import nodemailer from "nodemailer";

const mailer = await import("./mailer.js");
const { normalizeMailLang } = await import("./mail-language.js");
const ok = (name) => console.log(`✓ ${name}`);

// Gönderen adı: ortam "Remote Internal" dese de "Örnek Workspace".
assert.equal(mailer.bareMailAddress("Remote Internal <x@acme.example>"), "x@acme.example");
assert.equal(mailer.bareMailAddress("x@acme.example"), "x@acme.example");
for (const from of [{ name: "Remote Internal", address: "Remote Internal <x@acme.example>" }, "Remote Internal <x@acme.example>", { name: "DeployVera", address: "x@acme.example" }]) {
  const branded = mailer.brandInternalMail({ from, subject: "s", text: "t", html: "h" });
  assert.deepEqual(branded.from, { name: "Örnek Workspace", address: "x@acme.example" });
}
const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
const raw = (await transport.sendMail({ ...mailer.brandInternalMail({ from: "Remote Internal <x@acme.example>", subject: "s", text: "t" }), to: "a@acme.example" })).message.toString();
const fromLine = raw.match(/^From: .*$/m)[0];
assert.ok(!/Remote/.test(fromLine), fromLine);
assert.match(fromLine, /=\?UTF-8\?[QB]\?.*\?= <x@acme\.example>/, fromLine);
ok("From display name is Örnek Workspace (RFC 2047 encoded), address kept");

// Marka yalnız bir kez, başlıktan önce; ilk görünen metin ön metindir.
const visibleBeforeHeading = (html) => {
  const head = html.split(/<h1/i)[0].replace(/<div style="display:none[\s\S]*?<\/div>/i, "").replace(/<style[\s\S]*?<\/style>/gi, "");
  return head.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
};
for (const lang of ["tr", "en"]) {
  const mails = [
    mailer.loginAlertTemplate({ name: "Ali", signedInAt: new Date(), ip: "10.0.0.1", userAgent: "x", lang, securityUrl: "https://workspace.internal.example/s" }),
    mailer.passwordChangedTemplate({ lang }),
    mailer.otpTemplate({ otp: "123456", minutes: 10, lang }),
  ];
  for (const mail of mails) {
    const branded = mailer.brandInternalMail({ from: "x@acme.example", subject: mail.subject, text: mail.text, html: mail.html });
    const shown = visibleBeforeHeading(branded.html);
    assert.equal(shown.split("Örnek Workspace").length - 1, 1, `marka tekrarı: "${shown}"`);
    const bodyStart = branded.html.slice(branded.html.indexOf("<body"));
    assert.match(bodyStart.replace(/^<body[^>]*>\s*/, ""), /^<div style="display:none/, "ön metin <body>'nin ilk öğesi olmalı");
  }
}
ok("brand appears once before the heading; hidden preheader comes first");

// Dil: kullanıcıda dil yoksa Internal'da tr; şifre değişikliği Türkçe.
assert.equal(normalizeMailLang(undefined), "tr");
assert.equal(normalizeMailLang(""), "tr");
assert.equal(normalizeMailLang("en-US"), "en");
const changed = mailer.passwordChangedTemplate({ lang: normalizeMailLang(null) });
assert.equal(changed.subject, "Şifreniz değiştirildi");
assert.ok(/Hesabınızın şifresi/.test(changed.text));
ok("password changed defaults to Turkish in Internal mode");

// Örnek Workspace: kullanıcıya görünen hiçbir metinde DeployVera / Veyra / Vera geçmez. Veritabanısız.
process.env.INTERNAL_MODE = "true";
process.env.PANEL_URL = "https://workspace.internal.example";
delete process.env.INTERNAL_BRAND_NAME;
delete process.env.MAIL_LOGO_URL;
// SMTP "yapılandırılmış" ama ulaşılamaz: gerçek adrese gönderim denenir ve hata verir, .invalid adrese hiç denenmez.
Object.assign(process.env, {
  SMTP_HOST_ALT: "127.0.0.1", SMTP_PORT_ALT: "1", MAIL_USER_ALT: "u", MAIL_PASS_ALT: "p",
  MAIL_FROM_ADDRESS_ALT: "workspace@internal.example", SMTP_SECURE_ALT: "false", MAIL_ALLOWED_DOMAINS: "",
});

import assert from "node:assert/strict";

const mailer = await import("./mailer.js");
const mode = await import("./internal-mode.js");
const { sendNetgsmOtp } = await import("./netgsm.js");

const FORBIDDEN = /deployvera|veyra|\bvera\b/i;
const ok = (name) => console.log(`✓ ${name}`);

assert.equal(mode.internalBrandName(), "Örnek Workspace");
assert.equal(mode.internalBrandName({ INTERNAL_BRAND_NAME: " Workspace X " }), "Workspace X");
assert.equal(mode.internalSelfSignupEnabled, undefined, "INTERNAL_SELF_SIGNUP kaçış kapısı kaldırıldı");
assert.equal(mode.internalPm2Enabled({ PM2_BRIDGE_URL: "http://x", PM2_BRIDGE_TOKEN: "t" }), true);
assert.equal(mode.internalPm2Enabled({ PM2_BRIDGE_URL: "http://x" }), false);
ok("brand helpers and env defaults");

// Metin yeniden yazımı: bağlantı, ad, e-posta alanı.
const rewritten = mode.internalBrandText("DeployVera - Veyra https://deployvera.com/clientarea ve api.deployvera.com");
assert.ok(!FORBIDDEN.test(rewritten), rewritten);
assert.ok(rewritten.includes("https://workspace.internal.example/clientarea"));
// Kullanıcı verisi bozulmaz: "Vera" adlı kişi, "veyra-bot" adlı proje olduğu gibi kalır.
assert.equal(mode.internalBrandText("Hoş geldiniz, Vera"), "Hoş geldiniz, Vera");
assert.equal(mode.internalBrandText("veyra-bot başarısız"), "veyra-bot başarısız");
ok("brand text rewrite removes names and deployvera.com links");

// Çok dilli şablonlar: gönderimden hemen önceki kapı + şablonun kendi iskeleti.
const samples = [];
for (const lang of ["tr", "en", "de", "fr", "zh"]) {
  const otp = mailer.otpTemplate({ otp: "123456", minutes: 10, lang });
  const reset = mailer.resetTemplate({ link: "https://workspace.internal.example/reset?t=1", minutes: 60, lang });
  const alert = mailer.loginAlertTemplate({ name: "Ali", signedInAt: new Date(), ip: "10.0.0.1", userAgent: "x", lang, securityUrl: "https://workspace.internal.example/s" });
  const changed = mailer.passwordChangedTemplate({ lang, byAdmin: true });
  samples.push(otp, reset, alert, changed);
}
for (const mail of samples) {
  const branded = mailer.brandInternalMail({ from: { name: "DeployVera", address: "a@internal.example" }, subject: mail.subject, text: mail.text, html: mail.html });
  for (const part of [branded.from.name, branded.subject, branded.text, branded.html]) {
    assert.ok(!FORBIDDEN.test(part ?? ""), `marka kaldı: ${String(part).match(FORBIDDEN)?.[0]} | ${mail.subject}`);
  }
  assert.ok(!/deployvera\.com/i.test(branded.html ?? ""));
  assert.ok((branded.html ?? "").includes("Örnek Workspace"));
}
ok("all internal mail templates (5 languages) carry the brand and no DeployVera/Veyra/Vera");

// Logo: DeployVera simgesi Internal'da kullanılmaz (MAIL_LOGO_URL yoksa hiç gösterilmez).
const otpHtml = mailer.otpTemplate({ otp: "1", minutes: 5, lang: "en" }).html;
assert.ok(!/<img/i.test(otpHtml), "logo yok");
assert.ok(!/Push\. Deploy\. Done/.test(otpHtml));
ok("email layout drops the DeployVera logo and tagline");

// SMS
let body;
await sendNetgsmOtp({
  to: "5551112233", otp: "654321",
  env: { INTERNAL_MODE: "true", NETGSM_USERCODE: "u", NETGSM_PASSWORD: "p", NETGSM_MSGHEADER: "INTERNAL" },
  fetchImpl: async (_url, options) => { body = JSON.parse(options.body); return { ok: true, json: async () => ({ code: "00" }) }; },
});
assert.ok(!FORBIDDEN.test(JSON.stringify(body)), JSON.stringify(body));
assert.equal(body.appname, "Örnek Workspace");
assert.match(body.msg, /^Örnek Workspace dogrulama kodunuz: 654321$/);
ok("sms uses the brand name");

// Yanıt metinleri: yalnız mesaj anahtarları markalanır, işlevsel değerler (DNS kaydı) değişmez.
const response = mode.internalBrandResponse({
  status: "Reconnect in DeployVera", message: "Veyra says hi",
  records: [{ name: "_deployvera.example.com", purpose: "OWNERSHIP" }], nested: { detail: "DeployVera log" },
}, { brand: "Örnek Workspace", origin: "https://x" });
assert.equal(response.status, "Reconnect in Örnek Workspace");
assert.equal(response.message, "Örnek Workspace says hi");
assert.equal(response.records[0].name, "_deployvera.example.com");
assert.equal(response.nested.detail, "DeployVera log", "detail/log kullanıcı verisi taşır, markalanmaz");
ok("json response branding touches message keys only");

// Veyra / asistan yolları Internal'da 404.
for (const path of ["/api/assistant/v1/me", "/api/assistant/ask", "/api/admin/veyra", "/api/admin/veyra/open", "/api/veyra/x"]) assert.equal(mode.isInternalVeyraPath(path), true, path);
for (const path of ["/api/assistants-not", "/api/admin/users", "/api/login"]) assert.equal(mode.isInternalVeyraPath(path), false, path);
let blocked;
mode.internalVeyraBlockMiddleware({ path: "/api/assistant/v1/me" }, { status: (code) => ({ json: (body) => { blocked = { code, body }; } }) }, () => assert.fail("geçmemeli"));
assert.deepEqual(blocked, { code: 404, body: { status: "Not found" } });
ok("veyra/assistant paths are 404 in internal mode");

// Yönlendirilemeyen sentetik adrese posta gitmez.
assert.equal(mode.isUndeliverableAddress("ali@users.invalid"), true);
assert.equal(mode.isUndeliverableAddress("ali@acme.example"), false);
assert.deepEqual(await mailer.sendOtpMail({ to: "ali@users.invalid", otp: "1", expiresInSeconds: 300, lang: "tr" }), { delivered: false });
await assert.rejects(mailer.sendOtpMail({ to: "ali@acme.example", otp: "1", expiresInSeconds: 300, lang: "tr" }), "gerçek adrese SMTP denenir");
ok("undeliverable .invalid recipients are skipped, real recipients still attempted");
process.exit(0);

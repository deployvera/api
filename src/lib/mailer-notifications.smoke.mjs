import assert from "node:assert/strict";

process.env.INTERNAL_MODE = "false"; // production-wording test: independent of the ambient Internal mode
const {
  adminDeploymentFailureTemplate,
  adminVerifiedUserTemplate,
  adminServiceOrderTemplate,
  adminTicketActivityTemplate,
  complimentaryExpiryTemplate,
  complimentaryRevokedTemplate,
  deploymentFailureTemplate,
  loginAlertTemplate,
  replyToFor,
} = await import("./mailer.js");

assert.equal(replyToFor("system", {}), "support@deployvera.com");
assert.equal(replyToFor("manual", {}), "founder@deployvera.com");
assert.equal(
  replyToFor("system", { SUPPORT_EMAIL: "help@example.com" }),
  "help@example.com",
);
assert.equal(
  replyToFor("manual", { MANUAL_REPLY_TO_EMAIL: "founder@example.com" }),
  "founder@example.com",
);

const registration = adminVerifiedUserTemplate({
  user: {
    email: "new-user@example.com",
    name: "Ada <script>",
    surname: "Lovelace",
    status: "ACTIVE",
    email_verified: true,
    signup_country_code: "JP",
    signup_country: "Japan",
    signup_city: "Tokyo",
    signup_ip: "203.0.113.42",
    signup_isp: "NTT Communications",
    preferred_language: "zh",
    source: "referral",
    medium: "forum",
    referrer_host: "linux.do",
    landing_path: "/zh/register",
  },
  registeredAt: "2026-09-09T12:00:00.000Z",
});

assert.equal(registration.subject, "Yeni kullanıcı hesabı doğrulandı");
assert.doesNotMatch(registration.html, /PENDING_VERIFICATION/);
assert.match(registration.html, /Doğrulama zamanı/);
assert.match(registration.html, /JP · Japan \/ Tokyo/);
assert.match(registration.html, /203\.0\.113\.42 · NTT Communications/);
assert.match(registration.html, /linux\.do \(referral \/ forum\)/);
assert.match(registration.text, /Nereden geldi: linux\.do/);
assert.match(registration.text, /new-user@example\.com/);
assert.match(registration.html, /Ada &lt;script&gt; Lovelace/);
assert.doesNotMatch(registration.html, /Ada <script>/);

const numbered = adminVerifiedUserTemplate({ user: { email: "n@example.com", status: "ACTIVE" }, customerNumber: 1234 });
assert.equal(numbered.subject, "Yeni kullanıcı hesabı doğrulandı · 1.234. müşteri");
assert.match(numbered.text, /Sıra: 1\.234\. müşteri/);
assert.match(numbered.html, /1\.234\. müşterisi/);
for (const bad of [null, 0, -3, 1.5, "7"]) {
  assert.equal(adminVerifiedUserTemplate({ user: { email: "n@example.com" }, customerNumber: bad }).subject, "Yeni kullanıcı hesabı doğrulandı");
}

const order = adminServiceOrderTemplate({
  user: { email: "customer@example.com" },
  service: { plan_id: "container-basic", billing_cycle: "MONTHLY" },
  invoice: {
    number: "DV-2026-0003",
    total: 118.8,
    currency: "TRY",
    paid: false,
  },
  planName: "Docker Başlangıç",
});

assert.equal(order.subject, "Yeni hizmet siparişi: Docker Başlangıç");
assert.match(order.text, /customer@example\.com/);
assert.match(order.text, /DV-2026-0003/);
assert.match(order.text, /118,80 ₺/);
assert.match(order.text, /Ödeme bekliyor/);

const ticketCreated = adminTicketActivityTemplate({
  ticket: {
    id: "ticket-1",
    number: 42,
    subject: "Sunucu <script>alert(1)</script>\r\nBcc: attacker@example.com",
    department: "TECHNICAL",
    priority: "HIGH",
  },
  customerEmail: "customer@example.com",
  activity: "CREATED",
  message: "Yardım <img src=x onerror=alert(1)>",
});
assert.match(ticketCreated.subject, /^\[Destek\] Yeni destek talebi #\d{4}-10-0142/);
assert.doesNotMatch(ticketCreated.subject, /\r|\n/);
assert.match(ticketCreated.text, /customer@example\.com/);
assert.match(ticketCreated.text, /tiramisu\/tickets\/ticket-1/);
assert.match(ticketCreated.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
assert.match(ticketCreated.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
assert.doesNotMatch(ticketCreated.html, /<img src=x/);

const ticketReply = adminTicketActivityTemplate({
  ticket: { id: "ticket-1", number: 42, subject: "Sunucu", department: "TECHNICAL", priority: "NORMAL" },
  customerEmail: "customer@example.com",
  activity: "CUSTOMER_REPLY",
  message: "Yeni yanıt",
});
assert.match(ticketReply.subject, /müşteri yanıtı/);
assert.match(ticketReply.text, /Yeni yanıt/);

const login = loginAlertTemplate({
  name: "Ada <script>",
  signedInAt: "2026-09-10T08:34:56.000Z",
  ip: "203.0.113.4",
  userAgent: "Example Browser <unsafe>",
  lang: "en",
  securityUrl: "https://deployvera.com/clientarea/settings",
});
assert.equal(login.subject, "New sign-in to your account");
assert.match(login.text, /203\.0\.113\.4/);
assert.match(login.html, /Ada &lt;script&gt;/);
assert.match(login.html, /https:\/\/deployvera\.com\/brand\/misc\/deployvera-email-icon-nova-88\.png/);
assert.match(login.html, /alt="DeployVera"/);
assert.match(login.html, /#c6f35c/);
assert.match(login.html, /color:#0c1305/);
assert.doesNotMatch(login.html, /#155b57|#db926a|#b17b58|#2875cc|deployvera-app-icon|var\(--/i);
assert.match(login.html, /Example Browser &lt;unsafe&gt;/);
assert.doesNotMatch(login.html, /Example Browser <unsafe>/);

const buildFailure = deploymentFailureTemplate({
  deployment: { id: "deployment-1", name: "site <unsafe>" },
  panelUrl: "https://deployvera.com/clientarea/deployments/deployment-1",
  theme: "dark",
  lang: "tr",
});
assert.equal(buildFailure.subject, "Derleme başarısız: site <unsafe>");
assert.match(buildFailure.text, /clientarea\/deployments\/deployment-1/);
assert.match(buildFailure.html, /site &lt;unsafe&gt;/);
assert.doesNotMatch(buildFailure.html, /site <unsafe>/);

const adminFirst = adminDeploymentFailureTemplate({
  deployment: { id: "d1", name: "site", firstBuild: true, failureReason: { code: "configuration", confidence: "detected" } },
  customerEmail: "a@example.com",
});
assert.match(adminFirst.subject, /İlk derleme başarısız: site/);
assert.match(adminFirst.text, /Olası neden: Ortam değişkeni \(\.env\) eksik veya geçersiz/);
assert.match(adminFirst.html, /Olası neden/);
const adminPossible = adminDeploymentFailureTemplate({
  deployment: { id: "d1", name: "site", failureReason: { code: "compile", confidence: "possible" } },
  customerEmail: "a@example.com",
});
assert.match(adminPossible.subject, /^\[Dağıtım\] Derleme başarısız/);
assert.match(adminPossible.text, /\(olası\)/);
// Tanı yoksa satır hiç eklenmez; çalışma zamanı hatalarında da neden gösterilmez.
assert.doesNotMatch(adminDeploymentFailureTemplate({ deployment: { id: "d1", name: "site" }, customerEmail: "a@example.com" }).text, /Olası neden/);
assert.doesNotMatch(adminDeploymentFailureTemplate({ deployment: { id: "d1", name: "site", failureKind: "runtime", failureReason: { code: "port", confidence: "detected" } }, customerEmail: "a@example.com" }).text, /Olası neden/);

for (const failureKind of ["runtime", "health"]) {
  const failure = deploymentFailureTemplate({
    deployment: { id: "app", name: "site <unsafe>", failureKind },
    panelUrl: "https://deployvera.com/clientarea/deployments/app",
    lang: "tr",
  });
  assert.match(failure.subject, failureKind === "runtime" ? /yeniden başlatma döngüsünde/ : /sağlık kontrolü/);
  assert.doesNotMatch(failure.subject, /Derleme başarısız/);
  assert.match(failure.html, /site &lt;unsafe&gt;/);
  assert.match(failure.text, /clientarea\/deployments\/app/);
}

const complimentary = complimentaryExpiryTemplate({
  service: { id: "service-1", label: "Blog <unsafe>" },
  daysRemaining: 3,
  lang: "tr",
  panelUrl: "https://deployvera.com/clientarea/services/service-1",
});
assert.equal(complimentary.subject, "Ücretsiz hizmetinizin süresi doluyor");
assert.match(complimentary.text, /3 gün sonra/);
assert.match(complimentary.text, /ücretli aboneliğe geçer/);
assert.doesNotMatch(complimentary.text, /iletişime geçin/);
assert.match(complimentary.html, /Blog &lt;unsafe&gt;/);
assert.doesNotMatch(complimentary.html, /Blog <unsafe>/);

const revokedMail = complimentaryRevokedTemplate({
  service: { id: "service-1", label: "Blog <unsafe>" },
  endsAt: new Date("2027-01-19T09:00:00Z"),
  lang: "tr",
  panelUrl: "https://deployvera.com/clientarea/services/service-1",
});
assert.match(revokedMail.subject, /19 Ocak 2027/);
assert.match(revokedMail.text, /ödeme yapmanız gerekir/);
assert.match(revokedMail.html, /Blog &lt;unsafe&gt;/);
assert.doesNotMatch(revokedMail.html, /Blog <unsafe>/);

console.log("mailer notification smoke: ok");

const { otpTemplate, resetTemplate, passwordChangedTemplate, invoiceTemplate, paymentTemplate, overdueTemplate, suspendedTemplate } = await import("./mailer.js");
for (const lang of ["de", "fr"]) {
  const otp = otpTemplate({ otp: "123456", minutes: 10, lang });
  assert.match(otp.html, new RegExp(`<html lang="${lang}">`));
  assert.match(otp.text, lang === "de" ? /10 Minuten/ : /10 minutes/);
  assert.match(otp.text, /123456/);
  const reset = resetTemplate({ lang, minutes: 15, link: "https://example.com/reset?a=1&b=2" });
  assert.match(reset.html, /reset\?a=1&amp;b=2/);
  assert.match(reset.text, /15/);
  const changed = passwordChangedTemplate({ lang });
  assert.match(changed.text, lang === "de" ? /abgemeldet/ : /sessions ont été fermées/);
  const args = { lang, invoice: { number: "TEST-42", subtotal: 100, tax: 20, total: 120, currency: "EUR" }, panelUrl: "https://example.com/invoice" };
  for (const template of [invoiceTemplate, paymentTemplate, overdueTemplate, suspendedTemplate]) {
    const result = template(args);
    assert.match(result.text, /TEST-42/);
    assert.match(result.html, lang === "de" ? /Rechnungsnummer/ : /N° de facture/);
    assert.doesNotMatch(result.html, /Fatura no|Ara toplam/);
  }
  for (const template of [complimentaryExpiryTemplate, complimentaryRevokedTemplate]) {
    const result = template({ service: { label: "App <unsafe>" }, daysRemaining: 3, endsAt: new Date("2027-01-19T09:00:00Z"), lang, panelUrl: "https://example.com/service" });
    assert.match(result.text, template === complimentaryExpiryTemplate ? /3/ : /2027/);
    assert.match(result.html, /App &lt;unsafe&gt;/);
    assert.doesNotMatch(result.html, /App <unsafe>/);
  }
}
console.log("German/French customer mail templates: ok");

// Freemium upgrade mails must link to an existing plan id (container-basic), never the retired container-starter.
{
  const { freemiumUpsellTemplate } = await import("./mailer.js");
  for (const lang of ["tr", "en", "de", "fr", "zh"]) {
    for (const stage of ["day7_custom_domain", "day21_growth"]) {
      const mail = freemiumUpsellTemplate({ name: "Ada", lang, stage });
      for (const body of [mail.text, mail.html]) {
        assert.match(body, /\/clientarea\/order\?category=container&(?:amp;)?plan=container-basic/);
        assert.doesNotMatch(body, /container-starter/);
      }
    }
  }
  console.log("freemium upsell mail links: ok");
}

// ---- Dil tutarlılığı: her müşteri e-postası × tr/en/de/fr/zh ----
// Etiket, konu, gövde, düğme aynı dilde olmalı; zh dışında CJK, tr dışında Türkçe harf,
// de/fr gövdelerinde İngilizce anahtar sözcük bulunmamalı; bilinmeyen/boş dil → en.
{
  const m = await import("./mailer.js");
  const { normalizeMailLang } = await import("./mail-language.js");
  const HAN = /[一-鿿]/;
  const TRCH = /[ğşıİĞŞ]/;
  const EN_WORDS = /\b(the|your|you|and|please|account|reply|invoice|payment|password|click)\b/i;
  const invoice = { number: "DV-1", total: 100, currency: "TRY", subtotal: 80, tax_amount: 20, tax_rate: 20, id: 1 };
  const ticket = { id: 7, subject: "Konu" };
  const deployment = { name: "app", id: 1, status: "FAILED" };
  const url = "https://x.test";
  const kinds = (l) => ({
    otp: m.otpTemplate({ otp: "123456", minutes: 5, lang: l }),
    reset: m.resetTemplate({ link: url, minutes: 30, lang: l }),
    pwChanged: m.passwordChangedTemplate({ lang: l }),
    pwChangedAdmin: m.passwordChangedTemplate({ lang: l, byAdmin: true }),
    agentPat: m.agentAccessGrantedTemplate({ lang: l, kind: "pat", label: "k" }),
    agentOauth: m.agentAccessGrantedTemplate({ lang: l, kind: "oauth", label: "a" }),
    login: m.loginAlertTemplate({ name: "Ada", signedInAt: new Date(), ip: "1.1.1.1", userAgent: "UA", lang: l, securityUrl: url }),
    invoice: m.invoiceTemplate({ invoice, lang: l, panelUrl: url }),
    payment: m.paymentTemplate({ invoice, lang: l, panelUrl: url, hasAttachment: true }),
    overdue: m.overdueTemplate({ invoice, lang: l, panelUrl: url }),
    suspended: m.suspendedTemplate({ invoice, lang: l, panelUrl: url }),
    complimentary: m.complimentaryExpiryTemplate({ service: { label: "S" }, daysRemaining: 3, lang: l, panelUrl: url }),
    complimentaryRevoked: m.complimentaryRevokedTemplate({ service: { label: "S" }, endsAt: new Date("2027-01-19T09:00:00Z"), lang: l, panelUrl: url }),
    ticket: m.ticketReplyTemplate({ ticket, reply: "ok", lang: l, panelUrl: url }),
    onboarding: m.onboardingNudgeTemplate({ name: "Ada", lang: l, senderName: "Y" }),
    freemium: m.freemiumUpsellTemplate({ name: "Ada", lang: l }),
    runtimeSuspicion: m.runtimeProcessSuspicionTemplate({ name: "Ada", lang: l, deploymentName: "app", rule: "r" }),
    firstDeploy: m.firstDeployReviewTemplate({ name: "Ada", lang: l, deploymentName: "app" }),
    referral: m.referralInvitePromptTemplate({ name: "Ada", lang: l, referralCode: "c" }),
    newsletterConfirm: m.newsletterConfirmTemplate({ lang: l, link: url }),
    deployBuildFail: m.deploymentFailureTemplate({ deployment, panelUrl: url, lang: l }),
    deployHealthFail: m.deploymentFailureTemplate({ deployment: { ...deployment, failureKind: "health" }, panelUrl: url, lang: l }),
    deployLoopFail: m.deploymentFailureTemplate({ deployment: { ...deployment, failureKind: "runtime" }, panelUrl: url, lang: l }),
    advisory: m.criticalSecurityAdvisoryTemplate({ lang: l }),
    support: m.deploymentSupportTemplate({ deployment, subject: "s", message: "m", lang: l }),
  });
  for (const l of ["tr", "en", "de", "fr", "zh"]) {
    for (const [kind, mail] of Object.entries(kinds(l))) {
      const html = mail.html || ""; // onboarding markasız düz HTML: etiket/kabuk denetimi dışında
      const all = `${mail.subject}\n${mail.text}\n${html}`;
      assert.ok(mail.subject && mail.text, `${kind}/${l}: boş çıktı`);
      if (kind !== "onboarding") {
        assert.ok(html.includes(`<html lang="${l}">`), `${kind}/${l}: html lang`);
        // Veyra yayında değil: müşteri mailinde adı geçmemeli (DeployVera hariç).
        assert.doesNotMatch(all.replace(/deployvera/gi, ""), /veyra/i, `${kind}/${l}: Veyra geçiyor`);
      }
      if (l === "zh") assert.ok(HAN.test(mail.text), `${kind}/zh: gövde Çince olmalı`);
      else assert.ok(!HAN.test(all), `${kind}/${l}: Çince karakter bulunmamalı`);
      if (l !== "tr") assert.ok(!TRCH.test(`${mail.subject}\n${mail.text}`), `${kind}/${l}: Türkçe metin sızdı`);
      if (l === "de" || l === "fr") assert.ok(!EN_WORDS.test(`${mail.subject}\n${mail.text}`), `${kind}/${l}: İngilizce sözcük sızdı`);
    }
  }
  // Tek düşme kuralı: bilinmeyen/boş dil → en (asla tr ya da zh değil)
  for (const l of [undefined, null, "", "xx", "ja"]) {
    assert.equal(normalizeMailLang(l), "en");
    const otp = m.otpTemplate({ otp: "1", minutes: 5, lang: l });
    assert.ok(otp.html.includes(`<html lang="en">`) && !HAN.test(otp.html), `lang=${l}: en bekleniyordu`);
    assert.match(otp.subject, /verification code/);
  }
  assert.equal(normalizeMailLang("ZH-cn"), "zh");
}
console.log("mailer language consistency ok (23 kinds x 5 languages)");

// Mail türleri ayırt edilebilir: önem rengi (üst şerit + düğme), tür rozeti ve silme tarihi kutusu.
{
  const { suspendedPurgeWarningTemplate, suspendedTemplate, overdueTemplate } = await import("./mailer.js");
  const purge = suspendedPurgeWarningTemplate({ name: "Ada", lang: "tr", purgeAfter: "2026-12-23T10:00:00Z" });
  assert.match(purge.html, /class="nb-strip"[^>]*bgcolor="#ef5b5b"/);
  assert.match(purge.html, /Silme uyarısı · 7 gün/);
  assert.match(purge.html, /Silinme tarihi[\s\S]*23 Aralık 2026/);
  const invoice = { number: "DV-1", total: 10, amount: 10, currency: "USD", due_date: "2026-12-20", issued_at: "2026-12-10", status: "OVERDUE" };
  const suspended = suspendedTemplate({ invoice, lang: "en", panelUrl: "https://x.test" });
  const overdue = overdueTemplate({ invoice, lang: "en", panelUrl: "https://x.test" });
  assert.match(suspended.html, /Service suspended/);
  assert.match(overdue.html, /Payment overdue/);
  assert.notEqual(suspended.html.match(/class="nb-strip"[^>]*bgcolor="(#\w+)"/)[1], overdue.html.match(/class="nb-strip"[^>]*bgcolor="(#\w+)"/)[1]);
  console.log("mail severity/badge/date callout: ok");
}

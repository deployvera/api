// DB'siz: tutar dökümü (DV-2026-0022 sayıları), indirim etiketleri, fatura e-postalarında indirim satırı, sahip e-postası ([TEST] öneki),
// müşteri kurtarma metinleri (5 dil x 4 bildirim), ayar çözümleme, Internal kapıları ve yeniden deneme bağlantısı.
import assert from "node:assert/strict";

process.env.ADMIN_NOTIFICATION_EMAIL = "owner@example.test";
const { invoiceBreakdown, discountLabel, listPriceLabel } = await import("./invoice-breakdown.js");
const mailer = await import("./mailer.js");
const { recoveryCopy, RECOVERY_NOTICES, RECOVERY_LANGS, dateTimeText } = await import("./billing-recovery-copy.js");
const notices = await import("./billing-notices.js");
const { RETRYABLE_KINDS } = await import("./email-outbox.js");
const ok = (name) => console.log(`✓ ${name}`);

// DV-2026-0022: subtotal indirim SONRASI, total KDV dahil. Tutarlar DEĞİŞMEZ; liste fiyatı = subtotal + discount_amount.
const dv22 = { number: "DV-2026-0022", currency: "TRY", subtotal: "1143.25", tax_rate: "20.00", tax_amount: "228.65", total: "1371.90", discount_amount: "1098.42", discount_id: "dsc_x" };
{
  const b = invoiceBreakdown(dv22);
  assert.equal(b.list_price, "2241.67");
  assert.equal(b.net_subtotal, "1143.25");
  assert.equal(b.tax_amount, "228.65");
  assert.equal(b.total, "1371.90");
  assert.equal(b.discount.amount, "1098.42");
  assert.equal(b.discount.percent, "49.00", "yüzde saklı değilse tutarlardan türetilir");
  assert.equal(b.discount.kind, "OTHER");
  // KDV matematiği döküm tarafından değiştirilmez: net + KDV = toplam.
  assert.equal(Math.round((Number(b.net_subtotal) + Number(b.tax_amount)) * 100), Math.round(Number(b.total) * 100));
  assert.equal(invoiceBreakdown({ ...dv22, discount_amount: "0" }).discount, null, "indirim tutarı 0 ise döküm yok");
  assert.equal(invoiceBreakdown({ subtotal: "100", tax_rate: "20", tax_amount: "20", total: "120", currency: "USD" }).list_price, "100.00");
}
ok("breakdown: DV-2026-0022 list price 2241.67, 49% derived, VAT/total untouched");

{
  const code = invoiceBreakdown({ ...dv22, discount_kind: "CODE", discount_code: "KOD123", discount_percent: "50.00" });
  assert.equal(code.discount.percent, "50.00", "saklı yüzde türetilenin önüne geçer");
  assert.equal(discountLabel(code.discount, "tr"), "İndirim (KOD123, %50)");
  assert.equal(discountLabel(code.discount, "en"), "Discount (KOD123, %50)");
  assert.equal(discountLabel(code.discount, "de"), "Rabatt (KOD123, 50 %)");
  assert.equal(discountLabel(code.discount, "fr"), "Remise (KOD123, 50 %)");
  assert.equal(discountLabel(code.discount, "zh"), "折扣 (KOD123, 50%)");
  const founder = invoiceBreakdown({ ...dv22, discount_kind: "FOUNDER", discount_percent: "50" });
  assert.equal(discountLabel(founder.discount, "tr"), "Kurucu indirimi (%50)");
  const full = invoiceBreakdown({ subtotal: "0", tax_amount: "0", total: "0", tax_rate: "20", discount_amount: "2241.67", is_free_discount: true, discount_kind: "FREE", discount_percent: "100", currency: "TRY" });
  assert.equal(full.list_price, "2241.67");
  assert.equal(discountLabel(full.discount, "tr"), "Tam indirim (%100)");
  assert.equal(discountLabel(invoiceBreakdown({ ...dv22, is_free_discount: true }).discount, "tr").startsWith("Tam indirim"), true, "tür yoksa is_free_discount tam indirim sayılır");
  for (const lang of ["tr", "en", "de", "fr", "zh"]) assert.ok(listPriceLabel(lang));
  // %0 yazılmaz: saklı yüzde 0 + tutar > 0 -> yalnız kod ya da "İndirim".
  const zero = invoiceBreakdown({ ...dv22, discount_kind: "CODE", discount_code: "KOD", discount_percent: "0" });
  assert.equal(zero.discount.percent, null);
  assert.equal(discountLabel(zero.discount, "tr"), "İndirim (KOD)");
  assert.equal(discountLabel(invoiceBreakdown({ ...dv22, discount_percent: "0" }).discount, "tr"), "İndirim");
  // %100 kurucu indirimi: liste fiyatı yazılıysa "Kurucu indirimi (%100)"; yazılmadıysa tutarsız "Tam indirim (%100)".
  const f100 = invoiceBreakdown({ subtotal: "0", tax_amount: "0", total: "0", tax_rate: "20", currency: "TRY", discount_amount: "2241.67", discount_kind: "FOUNDER", discount_percent: "100" });
  assert.equal(discountLabel(f100.discount, "tr"), "Kurucu indirimi (%100)");
  assert.equal(f100.list_price, "2241.67");
  const f100unknown = invoiceBreakdown({ subtotal: "0", tax_amount: "0", total: "0", tax_rate: "20", currency: "TRY", discount_amount: "0", discount_kind: "FOUNDER", discount_percent: "100" });
  assert.equal(f100unknown.discount.amount, null);
  assert.equal(discountLabel(f100unknown.discount, "tr"), "Tam indirim (%100)");
}
ok("breakdown: code / founder / full-discount labels in five languages");

// Fatura e-postaları: indirim satırı dört şablonda da görünür; indirimsiz fatura eski satır düzenini korur.
{
  const withCode = { ...dv22, id: "11111111-1111-4111-8111-111111111111", discount_kind: "CODE", discount_code: "KOD123", discount_percent: "50" };
  for (const lang of ["tr", "en", "de", "fr", "zh"]) {
    for (const template of [mailer.invoiceTemplate, mailer.paymentTemplate, mailer.overdueTemplate, mailer.suspendedTemplate]) {
      const out = template({ invoice: withCode, lang, panelUrl: "https://x.test/i" });
      assert.ok(out.html.includes("KOD123"), `${lang}: kod html'de`);
      assert.ok(out.text.includes("KOD123"), `${lang}: kod düz metinde`);
      assert.match(out.text, /1[\s.,]098[.,]42/, `${lang}: indirim tutarı binlik ayraçlı`);
      assert.ok(out.html.includes("−"), `${lang}: eksi işaretli indirim`);
    }
  }
  const tr = mailer.paymentTemplate({ invoice: withCode, lang: "tr", panelUrl: "https://x.test/i" });
  assert.ok(tr.text.includes("İndirim (KOD123, %50): −1.098,42 ₺"));
  assert.ok(tr.text.includes("Genel toplam (KDV dahil): 1.371,90 ₺"));
  const plain = mailer.invoiceTemplate({ invoice: { ...dv22, discount_amount: "0", id: "x" }, lang: "tr", panelUrl: "https://x.test/i" });
  assert.ok(!plain.text.includes("İndirim") && !plain.html.includes("Liste fiyatı"));
  assert.ok(plain.html.indexOf("Genel toplam") < plain.html.indexOf("KDV hariç tutar"), "indirimsiz düzen değişmedi");
}
ok("invoice mails: discount line (list price, code, percent, amount) in all templates and five languages; no-discount layout unchanged");

// Sahip e-postası.
{
  const ctx = {
    invoice_id: "22222222-2222-4222-8222-222222222222", user_id: "33333333-3333-4333-8333-333333333333", email: "ada@example.test",
    number: "DV-2026-0099", currency: "TRY", total: "1371.90", subtotal: "1143.25", tax_rate: "20", tax_amount: "228.65", billing_kind: "INITIAL",
    status: "PAID", discount_amount: "1098.42", discount_kind: "CODE", discount_code: "KOD123", discount_percent: "50", plan_name: "Starter",
    billing_cycle: "MONTHLY", provider_label: "Paddle (kart/PayPal)", is_sandbox: false, user_role: "user",
  };
  const paid = mailer.adminBillingEventTemplate({ event: "OWNER_PAID", ctx, panel: "https://panel.test" });
  assert.equal(paid.subject, "Ödeme alındı: DV-2026-0099 · 1.371,90 ₺ · ada@example.test");
  for (const needle of ["ada@example.test", "DV-2026-0099", "İlk sipariş", "Paddle (kart/PayPal)", "İndirim (KOD123, %50)", "https://panel.test/tiramisu/users/33333333-3333-4333-8333-333333333333", "https://panel.test/tiramisu/invoices"]) {
    assert.ok(paid.text.includes(needle), `sahip e-postası: ${needle}`);
  }
  assert.ok(paid.html.includes("tiramisu/users/3333"));
  const test = mailer.adminBillingEventTemplate({ event: "OWNER_PAID", ctx: { ...ctx, is_sandbox: true }, panel: "https://panel.test" });
  assert.ok(test.subject.startsWith("[TEST] "), "sandbox konusu [TEST] ile başlar");
  assert.ok(test.html.includes("[TEST]"));
  const created = mailer.adminBillingEventTemplate({ event: "OWNER_CREATED", ctx, panel: "https://p.test" });
  assert.ok(created.subject.startsWith("Yeni sipariş faturası"));
  const renewalFailed = mailer.adminBillingEventTemplate({ event: "OWNER_FAILED", ctx: { ...ctx, billing_kind: "RENEWAL", status: "UNPAID", due_at: "2026-12-12T10:00:00Z" }, panel: "https://p.test" });
  assert.ok(renewalFailed.subject.startsWith("Yenileme ödenmedi"));
  const initialFailed = mailer.adminBillingEventTemplate({ event: "OWNER_FAILED", ctx: { ...ctx, status: "UNPAID" }, panel: "https://p.test" });
  assert.ok(initialFailed.subject.startsWith("Ödeme tamamlanmadı"));
  const problem = mailer.adminBillingEventTemplate({ event: "PAYMENT_FAILED", ctx: { user_id: ctx.user_id, email: "ada@example.test", total: 34.8, currency: "USD", provider_label: "Paddle", reason: "Paddle hata kodu: declined", is_sandbox: false }, panel: "https://p.test" });
  assert.ok(problem.subject.startsWith("Ödeme başarısız") && problem.subject.includes("34,80 USD"));
  const free = mailer.adminBillingEventTemplate({ event: "OWNER_PAID", ctx: { ...ctx, total: "0", subtotal: "0", tax_amount: "0", discount_kind: "FREE", discount_percent: "100", discount_code: null }, panel: "https://p.test" });
  assert.ok(free.text.includes("Tam indirim (%100)"));
}
ok("owner mail: customer email, invoice, amount, kind, provider, discount, admin links; [TEST] prefix for sandbox");

// providerLabel
{
  const p = notices.providerLabel;
  assert.equal(p({ status: "PAID", total: "10", pay_provider: "paddle" }), "Paddle (kart/PayPal)");
  assert.equal(p({ status: "PAID", total: "10", pay_provider: "iyzico", pay_method: "CREDIT_CARD" }), "iyzico (kart)");
  assert.equal(p({ status: "PAID", total: "10", pay_provider: "ADMIN_MANUAL", pay_method: "BANK_TRANSFER" }), "Havale/EFT (yönetici onayı)");
  assert.equal(p({ status: "PAID", total: "0", pay_provider: "auto" }), "Ücretsiz / %100 indirim");
  assert.equal(p({ status: "UNPAID", total: "10", service_provider: "MANUAL" }), "Henüz seçilmedi (ödeme bekleniyor)");
  assert.equal(p({ status: "UNPAID", total: "10", service_provider: "PADDLE" }), "Paddle");
}
ok("owner mail: payment provider labels");

// Müşteri kurtarma metinleri
{
  const base = { firstName: "Ada", number: "DV-2026-0101", plan: "Starter", cpu: 3, memoryMb: 6144, diskGb: 15, apps: 6, total: "1371.90", currency: "TRY", dueAt: "2026-12-13T12:00:00Z", periodStart: "2026-12-11T12:00:00Z" };
  const forbidden = /son fırsat|sadece bugün|yalnızca bugün|tükeniyor|kalan kontenjan|last chance|only today|hurry|act now|limited (time|spots)|letzte Chance|nur heute|dernière chance|seulement aujourd|仅限今天|最后机会|% off|indirim kodu|discount code|coupon/i;
  assert.deepEqual(RECOVERY_LANGS, ["tr", "en", "de", "fr", "zh"]);
  assert.equal(RECOVERY_NOTICES.length, 4);
  for (const lang of RECOVERY_LANGS) {
    for (const notice of RECOVERY_NOTICES) {
      const c = recoveryCopy({ ...base, lang, notice, cardEnabled: false });
      const all = [c.subject, c.greeting, c.lead, ...c.facts, ...c.paras, c.cta, c.sign].join("\n");
      assert.ok(c.subject && c.lead && c.cta && c.sign, `${lang}/${notice}: boş alan`);
      assert.ok(all.includes("DV-2026-0101") || notice === "RECOVERY_INITIAL_2", `${lang}/${notice}: fatura numarası`);
      assert.doesNotMatch(all, forbidden, `${lang}/${notice}: sahte kıtlık/aciliyet/indirim dili yok`);
      assert.doesNotMatch(all, /undefined|null|NaN/, `${lang}/${notice}: boş değişken sızmadı`);
      assert.ok(!c.paras.some((p) => /IBAN|havale\/EFT|bank details|Bankdaten|coordonnées bancaires|银行信息/i.test(p)), `${lang}/${notice}: havale/IBAN teklifi yok (Paddle tek yol)`);
      assert.ok(!c.paras.some((p) => /Paddle|PayPal/.test(p)), `${lang}/${notice}: kart kapalıyken kart sözü yok`);
      const withCard = recoveryCopy({ ...base, lang, notice, cardEnabled: true });
      assert.ok(withCard.paras.length === c.paras.length + 1, `${lang}/${notice}: kart açıkken kart satırı eklenir`);
      // Gerçek tek son tarih: yalnız vade. Tarihsiz çağrıda tarih cümlesi hiç yazılmaz.
      const noDue = recoveryCopy({ ...base, dueAt: null, lang, notice });
      assert.doesNotMatch([noDue.subject, noDue.lead, ...noDue.paras].join("\n"), /undefined|null|Invalid/, `${lang}/${notice}: tarihsiz`);
    }
    assert.ok(recoveryCopy({ ...base, lang, notice: "RECOVERY_INITIAL_2" }).facts.length === 3, `${lang}: plan gerçekleri (kaynaklar, uygulama, tutar)`);
    assert.ok(recoveryCopy({ ...base, lang, notice: "RECOVERY_INITIAL_3" }).subject.includes(dateTimeText(base.dueAt, lang)), `${lang}: konu gerçek vadeyi yazar`);
  }
  assert.match(recoveryCopy({ ...base, lang: "tr", notice: "RECOVERY_INITIAL_1" }).subject, /Ödemeniz tamamlanmadı, yardım edelim mi\?/);
  assert.match(recoveryCopy({ ...base, lang: "tr", notice: "RECOVERY_INITIAL_2" }).paras.join(" "), /İsterseniz ödemeden sonra ilk kurulumu birlikte yapalım/);
  // Resmi ton: "siz" (fatura e-postalarıyla aynı); "sen" kipi kalmamalı.
  for (const notice of RECOVERY_NOTICES) {
    const tr = recoveryCopy({ ...base, lang: "tr", notice, paymentFailure: true, cardEnabled: true });
    const all = [tr.subject, tr.greeting, tr.lead, ...tr.facts, ...tr.paras, tr.cta].join("\n");
    assert.doesNotMatch(all, /(?<![\p{L}])(sen|senin|seni|sana|ödemen|siparişin|faturan|kartın|kartınla|hizmetin|uygulamaların|istersen|yanıtlaman|takıldığın|vazgeçtiysen|istiyorsan|bakarız)(?![\p{L}])/iu, `tr/${notice}: sen kipi yok`);
  }
  // "ilk kurulumu birlikte yapalım" ve gerçek tarih korunur.
  // Yenileme: varsayılan NÖTR (ödeme denendi iddiası yok); kart sorunu yalnız kart açık + kayıtlı başarısız girişim varken.
  const neutral = recoveryCopy({ ...base, lang: "tr", notice: "RENEWAL_HELPER", cardEnabled: true, paymentFailure: false });
  assert.equal(neutral.subject, "Yenileme faturanız henüz ödenmedi");
  assert.doesNotMatch(neutral.lead, /kart/i);
  assert.doesNotMatch(neutral.subject + neutral.lead, /alınamadı|başarısız|reddedil/i);
  assert.match(neutral.paras[0], /askıya alınır/);
  const failedNoCard = recoveryCopy({ ...base, lang: "tr", notice: "RENEWAL_HELPER", cardEnabled: false, paymentFailure: true });
  assert.equal(failedNoCard.subject, "Yenileme faturanız henüz ödenmedi", "kart kapalıyken kart sorunu iddiası yok");
  const cardProblem = recoveryCopy({ ...base, lang: "tr", notice: "RENEWAL_HELPER", cardEnabled: true, paymentFailure: true });
  assert.match(cardProblem.subject, /Kartınızla ilgili bir sorun olabilir/);
  assert.match(cardProblem.lead, /Kartınızla ilgili/);
  for (const lang of ["en", "de", "fr", "zh"]) {
    const n = recoveryCopy({ ...base, lang, notice: "RENEWAL_HELPER", cardEnabled: true, paymentFailure: false });
    const c = recoveryCopy({ ...base, lang, notice: "RENEWAL_HELPER", cardEnabled: true, paymentFailure: true });
    assert.notEqual(n.subject, c.subject, `${lang}: nötr ve kart varyantı ayrı`);
    assert.doesNotMatch(n.lead, /card|Karte|carte|银行卡/i, `${lang}: nötr metin kart demez`);
    assert.match(c.lead, /card|Karte|carte|银行卡/i, `${lang}: kart varyantı kart der`);
  }
  // Bilinmeyen dil en'e düşer.
  assert.equal(recoveryCopy({ ...base, lang: "xx", notice: "RECOVERY_INITIAL_1" }).lang, "en");
}
ok("recovery copy: 5 languages x 4 notices; real deadline only; no fake scarcity; no IBAN offer, card only when enabled");

// Şablon: HTML/düz metin, bağlantı, dil etiketi
{
  const invoice = { id: "44444444-4444-4444-8444-444444444444", number: "DV-2026-0101", total: "1371.90", currency: "TRY", due_at: "2026-12-13T12:00:00Z", period_start: "2026-12-11T12:00:00Z", plan_name: "Starter", cpu_limit: "3", memory_mb: 6144, disk_gb: 15, app_quota: 6 };
  for (const lang of RECOVERY_LANGS) {
    for (const notice of RECOVERY_NOTICES) {
      const mail = mailer.billingRecoveryTemplate({ name: "Ada Lovelace", lang, notice, invoice, cardEnabled: true, panel: "https://panel.test" });
      assert.ok(mail.html.includes(`<html lang="${lang}">`));
      assert.ok(mail.html.includes("https://panel.test/clientarea/invoices/44444444-4444-4444-8444-444444444444/pay"));
      assert.ok(mail.text.includes("/clientarea/invoices/44444444-4444-4444-8444-444444444444/pay"));
      assert.ok(mail.text.includes("Ada") && !mail.text.includes("Lovelace"), "yalnız ilk ad");
    }
  }
  const noCard = mailer.billingRecoveryTemplate({ name: "", lang: "tr", notice: "RECOVERY_INITIAL_1", invoice, cardEnabled: false, panel: "https://panel.test" });
  assert.ok(noCard.text.includes("/clientarea/invoices/44444444-4444-4444-8444-444444444444\n"), "kart kapalıyken fatura ayrıntısına gider");
  assert.ok(noCard.text.startsWith("Merhaba,"));
}
ok("recovery template: html + text, correct pay link, first name only");

// Ayarlar
{
  const c = notices.billingNoticeConfig({});
  assert.deepEqual(c.initialMinutes, [60, 1440, 2400]);
  assert.equal(c.abandonMinutes, 30);
  assert.equal(c.ownerEnabled && c.recoveryEnabled && c.renewalHelper, true);
  assert.equal(c.cardEnabled, false);
  assert.equal(notices.billingNoticeConfig({ PAYMENTS_ENABLED: "true" }).cardEnabled, false, "PAYMENTS_ENABLED kartı açmaz");
  assert.equal(notices.billingNoticeConfig({ IYZICO_ENABLED: "true" }).cardEnabled, true);
  assert.equal(notices.billingNoticeConfig({ PADDLE_ENABLED: "true", PADDLE_ENV: "sandbox", PADDLE_API_KEY: "k", PADDLE_CLIENT_TOKEN: "t" }).cardEnabled, true);
  assert.equal(notices.billingNoticeConfig({ PADDLE_ENABLED: "true", PADDLE_ENV: "sandbox" }).cardEnabled, false, "Paddle açık ama yapılandırılmamış: kart yok");
  const custom = notices.billingNoticeConfig({ BILLING_RECOVERY_INITIAL_MINUTES: "120, 30, abc, 30, 600, 9000", BILLING_OWNER_ABANDON_MINUTES: "10", PADDLE_ENABLED: "true", PADDLE_ENV: "live", PADDLE_API_KEY: "k", PADDLE_CLIENT_TOKEN: "t", BILLING_RECOVERY_MAILS_ENABLED: "false" });
  assert.deepEqual(custom.initialMinutes, [30, 120, 600], "sıralı, tekrarsız, en çok 3");
  assert.equal(custom.abandonMinutes, 10);
  assert.equal(custom.recoveryEnabled, false);
  assert.equal(custom.cardEnabled, true);
  assert.deepEqual(notices.billingNoticeConfig({ BILLING_RECOVERY_INITIAL_MINUTES: "x" }).initialMinutes, [60, 1440, 2400]);
  const internal = notices.billingNoticeConfig({ INTERNAL_MODE: "true" });
  assert.equal(internal.ownerEnabled || internal.recoveryEnabled, false);
}
ok("config: configurable timings, switches, Internal disables both");

// Internal: gönderici hiç çağrılmaz, veritabanına dokunulmaz.
{
  const boom = () => { throw new Error("db/send must not be touched"); };
  const dbBoom = new Proxy(boom, { apply: boom });
  process.env.INTERNAL_MODE = "true";
  try {
    assert.deepEqual(await notices.deliverOwnerBillingEvents({ db: dbBoom, send: boom, config: { ownerEnabled: true } }), { due: 0, sent: 0 });
    assert.deepEqual(await notices.deliverRecoveryMails({ db: dbBoom, send: boom, config: { recoveryEnabled: true } }), { claimed: 0, sent: 0 });
    assert.deepEqual(await notices.notifyOwnerPaymentProblem({ db: dbBoom, send: boom, config: { ownerEnabled: true }, dedupeKey: "x" }), { sent: false });
  } finally { delete process.env.INTERNAL_MODE; }
}
ok("Internal: owner/recovery delivery returns before touching the database or SMTP");

// Yeniden deneme: tür tanımlı, aşama bağlamı gönderilir, ödenen fatura için durur.
{
  assert.ok(RETRYABLE_KINDS.includes("billing_recovery"));
  const { retryRow } = await import("./email-outbox-retry.js");
  const calls = [];
  const db = new Proxy(() => {}, { apply: async () => [] });
  const row = { id: "r1", kind: "billing_recovery", user_id: "u1", context: { invoiceId: "i1", stage: "RECOVERY_INITIAL_2" } };
  const common = { db, recoveryEligible: async () => true, userEmail: async () => "ada@example.test", isSuppressed: async () => false, senders: { billing_recovery: async (a) => { calls.push(a); return { delivered: true }; } } };
  assert.equal((await retryRow(row, { ...common, getInvoice: async () => ({ id: "i1", status: "UNPAID" }) })).outcome, "SENT");
  assert.equal(calls[0].context.stage, "RECOVERY_INITIAL_2");
  assert.equal(calls[0].outbox.retryOf, "r1");
  assert.equal((await retryRow(row, { ...common, getInvoice: async () => ({ id: "i1", status: "PAID" }) })).outcome, "NOT_APPLICABLE");
  assert.equal((await retryRow(row, { ...common, getInvoice: async () => ({ id: "i1", status: "CANCELLED" }) })).outcome, "NOT_APPLICABLE");
  assert.equal(calls.length, 1, "ödendi/iptal: yeniden gönderilmedi");
  // Askıya alma faturayı UNPAID bırakır: uygunluk kapısı kapalıysa (hizmet askıda/vade geçti/sandbox...) gönderilmez.
  assert.equal((await retryRow(row, { ...common, recoveryEligible: async () => false, getInvoice: async () => ({ id: "i1", status: "UNPAID" }) })).outcome, "NOT_APPLICABLE");
  assert.equal(calls.length, 1, "uygunluk kapısı kapalı: gönderilmedi");
}
ok("outbox retry: billing_recovery retries with its stage and stops on PAID/CANCELLED");

// Internal ticari tür listesi
{
  assert.equal(mailer.isInternalCommercialMailKind("admin_billing_event"), true);
  assert.equal(mailer.isInternalCommercialMailKind("billing_recovery"), true);
}
ok("Internal: new mail kinds are commercial (dropped before SMTP)");
process.exit(0);

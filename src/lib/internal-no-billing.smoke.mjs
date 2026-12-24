// Örnek Workspace: para, deneme ve ödeme yok. Veritabanısız: kapılar, nötrleme ve ticari e-posta türleri.
process.env.INTERNAL_MODE = "true";
Object.assign(process.env, {
  SMTP_HOST_ALT: "127.0.0.1", SMTP_PORT_ALT: "1", MAIL_USER_ALT: "u", MAIL_PASS_ALT: "p",
  MAIL_FROM_ADDRESS_ALT: "workspace@internal.example", SMTP_SECURE_ALT: "false", MAIL_ALLOWED_DOMAINS: "",
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { default: sql } = await import("../config/db.js");
const parity = await import("./panel-parity.js");
const mailer = await import("./mailer.js");
const { freemiumUpsellConfig } = await import("./freemium-upsell.js");
const { onboardingNudgeConfig } = await import("./onboarding-nudge.js");
const ok = (name) => console.log(`✓ ${name}`);
const src = (path) => readFile(new URL(path, import.meta.url), "utf8");

// 1) Kapalı uçlar: deneme, ücretsiz paket, davet indirimi, ücretli sipariş.
for (const [path, method] of [["/services/trial", "GET"], ["/services/trial", "POST"], ["/services/free", "POST"], ["/referrals", "GET"],
  ["/services", "POST"], ["/invoices", "GET"], ["/payments/paddle/checkout", "POST"]]) {
  assert.equal(parity.isInternalBlockedApiPath(path, method), true, `${method} ${path}`);
}
for (const [path, method] of [["/services", "GET"], ["/services/internal-project", "POST"], ["/services/abc", "GET"], ["/plans", "GET"]]) {
  assert.equal(parity.isInternalBlockedApiPath(path, method), false, `${method} ${path}`);
}
ok("internal: trial, free-plan, referral and paid-order endpoints are closed; project creation stays open");

// 2) Yanıt nötrleme: alan silinmez, tutar/deneme/indirim sıfırlanır; ücretsiz paket katalogdan çıkar.
const plans = parity.internalScrubCommercialResponse("/plans", {
  status: "ok", founderOffer: { total: 10 },
  plans: [
    { id: "container-free", monthly_price: "0", trial_days: 0 },
    { id: "container-starter", name: { tr: "Starter", en: "Starter" }, monthly_price: "199.00", yearly_price: "1900.00", yearly_total: "1900.00", trial_days: 14, paddle_product_id: "pro_1", paddle_monthly_price_id: "pri_1", paddle_yearly_price_id: "pri_2", cpu_limit: "1" },
  ],
});
assert.equal(plans.founderOffer, null);
assert.deepEqual(plans.plans.map((p) => p.id), ["container-starter"]);
assert.equal(plans.plans[0].monthly_price, "0");
assert.equal(plans.plans[0].yearly_total, null);
assert.equal(plans.plans[0].trial_days, 0);
assert.equal(plans.plans[0].paddle_product_id, null);
assert.equal(plans.plans[0].cpu_limit, "1");
assert.ok(!/starter/i.test(JSON.stringify(plans.plans[0].name)), "paket adı sızmamalı");
const svc = { id: "s1", plan_name: { tr: "Starter", en: "Starter" }, unit_price: "199.00", discount_percent: "20", is_trial: true, period_ends_at: "2026-12-30T00:00:00Z", paddle_subscription_id: "sub_1", label: "ERP", app_quota: 10 };
assert.deepEqual(parity.internalScrubCommercialResponse("/services", { services: [svc] }).services[0],
  { ...svc, plan_name: { tr: "Proje", en: "Project", de: "Projekt", fr: "Projet", zh: "项目" }, unit_price: "0", discount_percent: "0", is_trial: false, period_ends_at: null, paddle_subscription_id: null });
assert.equal(parity.internalScrubCommercialResponse("/services/s1", { service: svc, deployments: [] }).service.is_trial, false);
assert.equal(parity.internalScrubCommercialResponse("/me", { user: { discount_percent: "15", email: "a@b" } }).user.discount_percent, "0");
assert.deepEqual(parity.internalScrubCommercialResponse("/deployments", { x: 1 }), { x: 1 });
ok("internal: plan and service responses neutralise price, trial, discount and subscription fields");

// 3) Ara katman yalnızca Internal'da, yalnızca GET ve ilgili yollarda çalışır.
const run = (enabled, method, path, body) => {
  let out;
  const res = { json(b) { out = b; return this; } };
  parity.internalScrubCommercialMiddleware(() => enabled)({ method, path }, res, () => {});
  res.json(body);
  return out;
};
assert.equal(run(true, "GET", "/services/s1", { service: svc }).service.unit_price, "0");
assert.equal(run(false, "GET", "/services/s1", { service: svc }).service.unit_price, "199.00");
assert.equal(run(true, "POST", "/services", { service: svc }).service.unit_price, "199.00");
ok("internal: scrub middleware is gated by the flag and method");

// 4) Ticari e-posta türleri son kapıda düşer; OTP/şifre/güvenlik e-postaları düşmez.
for (const kind of ["invoice_issued", "invoice_paid", "invoice_overdue", "invoice_suspended", "complimentary_expiry", "complimentary_revoked",
  "freemium_upsell", "upgrade_offer", "upgrade_offer_followup", "feature_announcement", "resource_limit", "referral_invite_prompt", "referral_joined",
  "admin_service_order", "admin_trial_started", "admin_billing_event", "billing_recovery"]) {
  assert.equal(mailer.isInternalCommercialMailKind(kind), true, kind);
}
for (const kind of ["otp", "password_reset", "login_alert", "ticket_reply", "deployment_failure"]) {
  assert.equal(mailer.isInternalCommercialMailKind(kind), false, kind);
}
const result = await mailer.sendInvoiceMail({ to: "ali@acme.example", invoice: { id: "i1", number: "F-1", total: "1", currency: "TRY", subtotal: "1", tax_rate: "0", tax_amount: "0" }, lang: "tr" });
assert.equal(result.delivered, false);
ok("internal: invoice/upgrade/trial mails are suppressed before SMTP");

// 5) Zamanlanmış işler.
assert.equal(freemiumUpsellConfig({ INTERNAL_MODE: "true" }).enabled, false);
assert.equal(freemiumUpsellConfig({}).enabled, true);
assert.equal(onboardingNudgeConfig({ INTERNAL_MODE: "true" }).enabled, false);
const cron = await src("./billing-cron.js");
const cycle = cron.slice(cron.indexOf("export async function runBillingCycle"));
const internalBranch = cycle.slice(cycle.indexOf("if (internal)"), cycle.indexOf("const cancelled"));
for (const fn of ["expireInitialOrders", "renewDueServices", "suspendOverdueServices", "suspendExpiredTrials", "remindOverdue",
  "remindExpiringComplimentaryServices", "suspendExpiredComplimentaryServices", "processPaidDomainRegistrations", "billing_resources_to_stop"]) {
  assert.ok(!internalBranch.includes(fn), `Internal faturalama turu ${fn} çağırmamalı`);
}
assert.ok(internalBranch.includes("cleanup_stale_unverified_users"), "bakım işi korunmalı");
assert.match(cron, /runBillingCycle\(\{ internal = internalMode\(\) \}/);
ok("internal: billing cycle skips renewals, reminders, overdue/trial/complimentary suspension; maintenance stays");

// 6) Proje oluşturma: ücretsiz paket reddedilir, fiyat sıfır, dönem sonu yok.
const services = await src("./services.js");
assert.match(services, /planId === "container-free"\) throw new OrderError\("PLAN_NOT_FOUND"/);
assert.match(services, /'ACTIVE', 'MONTHLY', 0,/);
assert.match(services, /true, NOW\(\), NULL/);
ok("internal: internal projects are free of price and period end; the free plan id is rejected");

// Posta kutusu kaydı havuzda boşta bağlantı bırakır; kapatılmazsa süreç çıkmaz.
await sql.end({ timeout: 1 });

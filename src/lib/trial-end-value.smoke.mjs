import assert from "node:assert/strict";
import fs from "node:fs";

// DB-siz: değer özeti e-postası metinleri/şablonu, teslim döngüsü (sahte db/gönderici) ve askıya alma e-postası.
process.env.NODE_ENV = "test";
const { TRIAL_END_LANGS, TRIAL_END_STAGES, trialEndValueCopy } = await import("./trial-end-value-copy.js");
const { trialEndValueTemplate, suspendedTemplate } = await import("./mailer.js");
const { deliverTrialEndValueMails, summarizeTrialApps, trialEndValueConfig } = await import("./trial-end-value.js");

assert.deepEqual([...TRIAL_END_LANGS].sort(), ["de", "en", "fr", "tr", "zh"]);
assert.deepEqual(TRIAL_END_STAGES, ["days4", "days1"]);

const apps = [{ name: "my-shop", url: "https://my-shop.apps.example" }, { name: "api", url: null }];
const endsAt = "2026-12-20T10:00:00.000Z";
const HAN = /[一-鿿]/;
const TRCH = /[ğşıİĞŞ]/;

for (const lang of TRIAL_END_LANGS) {
  for (const stage of TRIAL_END_STAGES) {
    for (const withInvoice of [true, false]) {
      for (const monthlyPrice of [7, null]) {
        const mail = trialEndValueTemplate({
          name: "Ada Lovelace", lang, stage, apps, totalApps: 4, deploys: 12, endsAt,
          monthlyPrice, currency: "USD", invoiceId: withInvoice ? "11111111-2222-3333-4444-555555555555" : null,
        });
        const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
        const tag = `${lang}/${stage}/${withInvoice}/${monthlyPrice}`;
        assert.doesNotMatch(all, /undefined|null|NaN|\[object/, tag);
        assert.ok(mail.html.includes(`<html lang="${lang}">`), `${tag}: html lang`);
        assert.ok(mail.text.includes("my-shop") && mail.text.includes("https://my-shop.apps.example"), `${tag}: uygulama + canlı adres`);
        assert.ok(mail.text.includes("12"), `${tag}: dağıtım sayısı`);
        assert.ok(mail.text.includes("api"), `${tag}: adressiz uygulama da listelenir`);
        // 4 uygulamadan 2'si gösterildi: "diğerleri" satırı (2) bulunur.
        assert.match(mail.text, /\b2\b/, `${tag}: kalan uygulama sayısı`);
        assert.equal(/\$7|7\s?US\$|US\$\s?7|7,00|7\.00|\b7\b/.test(mail.text), monthlyPrice === 7, `${tag}: fiyat yalnız planda varsa`);
        const links = mail.text.match(/https?:\/\/[^\s]*\/clientarea\/[^\s]+/g) ?? [];
        assert.equal(links.length, 1, `${tag}: tek ödeme bağlantısı`);
        assert.ok(links[0].endsWith(withInvoice ? "/clientarea/invoices/11111111-2222-3333-4444-555555555555/pay" : "/clientarea/invoices"), `${tag}: ${links[0]}`);
        assert.doesNotMatch(mail.text, /order\?|discount=/, `${tag}: indirim/sipariş bağlantısı yok`);
        assert.doesNotMatch(mail.text, /(last chance|hurry|countdown|son şans|letzte chance|dernière chance|最后机会)/i, tag);
        assert.ok(!/%/.test(mail.text), `${tag}: indirim yüzdesi sözü yok`);
        assert.ok(mail.text.includes("Alex"), `${tag}: imza`);
        assert.ok(mail.text.length > 0 && mail.subject.length > 0);
        if (lang !== "zh") assert.doesNotMatch(all.replace(/<[^>]+>/g, ""), HAN, `${tag}: yabancı CJK`);
        if (lang !== "tr") assert.doesNotMatch(mail.text, TRCH, `${tag}: Türkçe harf`);
        if (lang === "zh") assert.match(mail.text, HAN);
      }
    }
  }
}

// "Hiçbir şey yapmazsan" ifadesi ve silinmeme sözü her dilde var.
for (const lang of TRIAL_END_LANGS) {
  const c = trialEndValueCopy({ lang, stage: "days4", apps, deploys: 1, endsAt });
  assert.ok(c.consequence.length > 80, lang);
}

// Saldırı: uygulama adı ve adres temizlenir (HTML/ctrl/boşluk), http adresi yazılmaz.
{
  const mail = trialEndValueTemplate({
    name: "<b>x</b>", lang: "en", stage: "days4", deploys: 0, endsAt,
    apps: [{ name: "<script>alert(1)</script>app", url: "javascript:alert(1)" }, { name: "ok", url: "http://plain.example" }],
  });
  assert.doesNotMatch(mail.html, /<script>/);
  assert.doesNotMatch(mail.text, /javascript:|http:\/\/plain/);
  assert.ok(!mail.text.includes("Successful deploys"), "0 dağıtımda satır yok");
}

// summarize: yalnız PUBLIC + adresli uygulamaya canlı adres.
{
  const s = summarizeTrialApps([
    { app_name: "a", app_domain: "a.apps.x", app_custom_domain: null, app_exposure: "PUBLIC", app_deploys: 3n, total_apps: 2n },
    { app_name: "b", app_domain: "b.apps.x", app_custom_domain: null, app_exposure: "PRIVATE", app_deploys: 4, total_apps: 2 },
  ]);
  assert.equal(s.deploys, 7);
  assert.equal(s.totalApps, 2);
  assert.deepEqual(s.apps, [{ name: "a", url: "https://a.apps.x" }, { name: "b", url: null }]);
}

// Askıya alma e-postası: deneme için "silinmedi" + yeniden açılma sözü her dilde; normal askıda eski metin.
const invoice = { number: "DV-9", total: 100, currency: "TRY", subtotal: 80, tax_amount: 20, tax_rate: 20, id: "x" };
for (const lang of TRIAL_END_LANGS) {
  const trial = suspendedTemplate({ invoice, lang, panelUrl: "https://x.test/pay", trial: true });
  const normal = suspendedTemplate({ invoice, lang, panelUrl: "https://x.test/pay" });
  assert.notEqual(trial.text, normal.text, lang);
  assert.match(trial.text, /DV-9/);
  assert.equal(normal.text, suspendedTemplate({ invoice, lang, panelUrl: "https://x.test/pay", trial: false }).text, "normal metin değişmedi");
}
assert.match(suspendedTemplate({ invoice, lang: "tr", panelUrl: "u", trial: true }).text, /silinmedi/);
assert.match(suspendedTemplate({ invoice, lang: "en", panelUrl: "u", trial: true }).text, /not been deleted/);

// Teslim döngüsü: sahte db + gönderici.
function fakeDb({ claimed, summary }) {
  const calls = [];
  const db = async (strings, ...values) => {
    const q = strings.join("?");
    calls.push({ q, values });
    if (q.includes("claim_trial_end_value_mails")) return claimed;
    if (q.includes("trial_end_value_summary")) return summary;
    if (q.includes("FROM plans")) return [{ price: "7.00" }];
    return [];
  };
  db.calls = calls;
  return Object.assign(db, { /* postgres helper: db(col) */ });
}
const row = {
  out_service_id: "s1", out_user_id: "u1", out_email: "ada@sirket.test", out_name: "Ada", out_language: "tr",
  out_stage: "days4", out_period_ends_at: new Date(endsAt), out_currency: "TRY", out_invoice_id: null,
};
const summary = [{ app_name: "my-shop", app_domain: "my-shop.apps.x", app_custom_domain: null, app_exposure: "PUBLIC", app_deploys: 5, total_apps: 1 }];
const ok = { ok: true };
{
  const sent = [];
  const db = fakeDb({ claimed: [row], summary });
  const r = await deliverTrialEndValueMails({
    db: Object.assign((s, ...v) => db(s, ...v), { calls: db.calls }),
    send: async (p) => { sent.push(p); return { delivered: true }; },
    config: { enabled: true }, checkDomain: async () => ok, isSuppressed: async () => false, logger: { warn() {} },
  });
  assert.deepEqual(r, { claimed: 1, sent: 1 });
  assert.equal(sent[0].stage, "days4");
  assert.equal(sent[0].deploys, 5);
  assert.equal(sent[0].currency, "TRY");
  assert.equal(sent[0].apps[0].url, "https://my-shop.apps.x");
  assert.ok(db.calls.some((c) => c.q.includes("record_trial_end_value_result") && c.values.includes("SENT")), "sonuç SENT yazıldı");
}
{
  // Bastırılmış alıcıya gönderilmez, SKIPPED_SUPPRESSED yazılır.
  const sent = [];
  const db = fakeDb({ claimed: [row], summary });
  const r = await deliverTrialEndValueMails({
    db: Object.assign((s, ...v) => db(s, ...v), { calls: db.calls }),
    send: async (p) => { sent.push(p); return { delivered: true }; },
    config: { enabled: true }, checkDomain: async () => ok, isSuppressed: async () => true, logger: { warn() {} },
  });
  assert.deepEqual(r, { claimed: 1, sent: 0 });
  assert.equal(sent.length, 0);
  assert.ok(db.calls.some((c) => c.q.includes("record_trial_end_value_result") && c.values.includes("SKIPPED_SUPPRESSED")));
}
{
  // Gönderim hatası: FAILED yazılır (SQL 6 saat sonra en çok 3 denemeye izin verir), döngü çökmez.
  const db = fakeDb({ claimed: [row], summary });
  const r = await deliverTrialEndValueMails({
    db: Object.assign((s, ...v) => db(s, ...v), { calls: db.calls }),
    send: async () => { throw new Error("smtp"); },
    config: { enabled: true }, checkDomain: async () => ok, isSuppressed: async () => false, logger: { warn() {} },
  });
  assert.deepEqual(r, { claimed: 1, sent: 0 });
  assert.ok(db.calls.some((c) => c.q.includes("record_trial_end_value_result") && c.values.includes("FAILED")));
}
{
  // Kapalıyken veritabanına hiç dokunulmaz.
  const db = fakeDb({ claimed: [row], summary });
  const r = await deliverTrialEndValueMails({ db: Object.assign((s, ...v) => db(s, ...v), { calls: db.calls }), config: { enabled: false } });
  assert.deepEqual(r, { claimed: 0, sent: 0 });
  assert.equal(db.calls.length, 0);
}
assert.equal(trialEndValueConfig({ INTERNAL_MODE: "true" }).enabled, false, "Internal'da kapalı");
assert.equal(trialEndValueConfig({ TRIAL_END_VALUE_MAIL_ENABLED: "false" }).enabled, false);
assert.equal(trialEndValueConfig({}).enabled, true);

// Askıya alma davranışı DEĞİŞMEDİ: deneme süresi dolunca hâlâ yalnız durdurma (silme yok) ve trial bayrağı e-postaya gider.
const cron = fs.readFileSync(new URL("./billing-cron.js", import.meta.url), "utf8");
const trialFn = cron.match(/async function suspendExpiredTrials[\s\S]*?\n}\n/)[0];
assert.match(trialFn, /stopAllForService/);
assert.match(trialFn, /stopAllManagedDatabasesForService/);
assert.doesNotMatch(trialFn, /remove|delete|terminate|cancelService/i, "deneme askısı hiçbir şeyi silmez");
assert.match(trialFn, /notifySuspended\(row\.user_email, invoice, \{ trial: true \}\)/);

console.log("trial-end-value smoke: ok");
process.exit(0);

// db/135 çift onay göçü ve admin_newsletter_audience denetimi.
// Operatör PGlite betiği migration'ları uyguladıktan sonra bu modülü çağırır; ad,
// o betiğin sözleşmesi gereği runLogArchiveDbChecks olarak da dışa aktarılır.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activateRegistrationSubscriber, confirmSubscriber, upsertPendingSubscriber } from "./newsletter-subscription.js";

export async function runNewsletterDoubleOptInChecks(db) {
  const q = (text, params) => db.query(text, params);
  const migration = readFileSync(new URL("../../db/135_newsletter_double_opt_in.sql", import.meta.url), "utf8");
  const status = async (email) => (await q("SELECT status, confirmed_at FROM newsletter_subscribers WHERE email = $1", [email]))[0];

  // Eski durum: göçten önce hepsi ACTIVE yazılıyordu, confirmed_at yoktu.
  await q("INSERT INTO users (email, password, email_verified, status) VALUES ('owner@verified.test','x',true,'ACTIVE'), ('never@unverified.test','x',false,'PENDING_VERIFICATION')");
  const rows = [
    ["footer-bot@yahoo.test", "FOOTER"],            // doğrulanmamış footer -> PENDING
    ["never@unverified.test", "REGISTRATION"],      // doğrulanmamış kayıt -> PENDING
    ["owner@verified.test", "REGISTRATION"],        // doğrulanmış kullanıcı -> ACTIVE
  ];
  for (const [email, source] of rows) {
    await q("INSERT INTO newsletter_subscribers (email, language, status, consent_source, consented_at) VALUES ($1,'tr','ACTIVE',$2, now() - interval '2 days')", [email, source]);
  }
  await q("INSERT INTO newsletter_subscribers (email, language, status, consent_source, consented_at) VALUES ('gone@x.test','tr','UNSUBSCRIBED','FOOTER', now())");

  await db.exec(migration); // idempotent: eski veriyi dönüştürür
  assert.equal((await status("footer-bot@yahoo.test")).status, "PENDING");
  assert.equal((await status("never@unverified.test")).status, "PENDING");
  const owner = await status("owner@verified.test");
  assert.equal(owner.status, "ACTIVE");
  assert.ok(owner.confirmed_at, "doğrulanmış kullanıcının abonesi confirmed_at alır");
  assert.equal((await status("gone@x.test")).status, "UNSUBSCRIBED");
  await q("INSERT INTO newsletter_subscribers (email, language) VALUES ('default@x.test','en')");
  assert.equal((await status("default@x.test")).status, "PENDING", "yeni satır varsayılanı PENDING");

  // Audience: yalnızca ACTIVE + confirmed_at; PENDING ve opt-out hariç.
  await q("INSERT INTO newsletter_subscribers (email, language, status) VALUES ('active-unconfirmed@x.test','en','ACTIVE')");
  await q("INSERT INTO newsletter_subscribers (email, language, status, confirmed_at) VALUES ('confirmed@x.test','en','ACTIVE', now()), ('optout@x.test','en','ACTIVE', now())");
  await q("INSERT INTO newsletter_opt_outs (email) VALUES ('optout@x.test')");
  await q("SET ROLE hosting_app");
  let audience;
  try { audience = (await q("SELECT email FROM admin_newsletter_audience('MARKETING')")).map((r) => r.email).sort(); }
  finally { await q("RESET ROLE"); }
  assert.deepEqual(audience, ["confirmed@x.test", "owner@verified.test"]);
  // Uygulama sorguları (postgres.js etiketli şablon -> $n uyarlayıcı).
  const tag = (strings, ...values) => q(strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ""), ""), values);
  assert.equal(await upsertPendingSubscriber(tag, { email: "New@Site.test", lang: "en", source: "FOOTER" }), "PENDING");
  assert.equal((await status("new@site.test")).confirmed_at, null);
  assert.equal(await confirmSubscriber(tag, "NEW@site.test"), true);
  const confirmed = await status("new@site.test");
  assert.equal(confirmed.status, "ACTIVE");
  assert.ok(confirmed.confirmed_at);
  assert.equal(await upsertPendingSubscriber(tag, { email: "new@site.test", lang: "de", source: "FOOTER" }), "ACTIVE", "ACTIVE satır yeniden gönderimde düşürülmez");
  assert.equal(await confirmSubscriber(tag, "ghost@site.test"), false, "olmayan adres onaylanmaz");
  assert.equal(await upsertPendingSubscriber(tag, { email: "gone@x.test", lang: "tr", source: "FOOTER" }), "PENDING", "UNSUBSCRIBED yeniden PENDING olur");
  // Kayıt: PENDING + REGISTRATION, OTP sonrası ACTIVE; footer kaynaklı PENDING'e dokunmaz.
  await upsertPendingSubscriber(tag, { email: "reg@site.test", lang: "tr", source: "REGISTRATION" });
  await upsertPendingSubscriber(tag, { email: "foot@site.test", lang: "tr", source: "FOOTER" });
  await activateRegistrationSubscriber(tag, "REG@site.test");
  await activateRegistrationSubscriber(tag, "foot@site.test");
  assert.equal((await status("reg@site.test")).status, "ACTIVE");
  assert.ok((await status("reg@site.test")).confirmed_at);
  assert.equal((await status("foot@site.test")).status, "PENDING");
  console.log("PASS db/135: eski ACTIVE -> PENDING/ACTIVE dönüşümü, varsayılan PENDING, audience yalnızca onaylıları alır");
}
export const runLogArchiveDbChecks = runNewsletterDoubleOptInChecks;

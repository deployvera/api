import assert from "node:assert/strict";

process.env.SESSION_SECRET ||= "test-secret-test-secret-test-secret";
const { weeklyDigestConfig, digestWindowOpen, deliverWeeklyDigests } = await import("./weekly-digest.js");
const { isoWeekKey, weeklyDigestCopy, digestHasActivity, DIGEST_LANGS } = await import("./weekly-digest-copy.js");
const { weeklyDigestTemplate } = await import("./mailer.js");
const { MARKETING_MAIL_KINDS } = await import("./email-quality.js");

const row = (o = {}) => ({
  deployment_id: "d1", project_name: "shop", live_domain: "shop-ab12.nimbusapp.com", custom_domain: null,
  visitors_this: 42, visitors_prev: 30, deploys_this: 2, first_visitors: false, ...o,
});

// Bayrak varsayılan KAPALI; Internal'da açık olsa da kapalı.
assert.equal(weeklyDigestConfig({}).enabled, false);
assert.equal(weeklyDigestConfig({ WEEKLY_APP_DIGEST_ENABLED: "true" }).enabled, true);
assert.equal(weeklyDigestConfig({ WEEKLY_APP_DIGEST_ENABLED: "true", INTERNAL_MODE: "true" }).enabled, false);
assert.deepEqual(weeklyDigestConfig({ WEEKLY_APP_DIGEST_DAY: "9", WEEKLY_APP_DIGEST_HOUR: "x" }), { enabled: false, day: 0, hour: 7 });
assert.ok(MARKETING_MAIL_KINDS.includes("weekly_app_digest"));

// ISO hafta + pencere.
assert.equal(isoWeekKey(new Date("2026-12-07T10:00:00Z")), "2026-W50");
assert.equal(isoWeekKey(new Date("2027-01-03T10:00:00Z")), "2026-W53");
assert.equal(isoWeekKey(new Date("2026-12-31T10:00:00Z")), "2026-W53");
const cfg = { enabled: true, day: 0, hour: 7 };
assert.equal(digestWindowOpen(new Date("2026-12-07T06:59:00Z"), cfg), false); // Pzt 06:59
assert.equal(digestWindowOpen(new Date("2026-12-07T07:00:00Z"), cfg), true);
assert.equal(digestWindowOpen(new Date("2026-12-10T01:00:00Z"), cfg), true);

// Etkinlik yok -> gönderilmez.
assert.equal(digestHasActivity([row({ visitors_this: 0, deploys_this: 0 })]), false);
assert.equal(digestHasActivity([row({ visitors_this: 0, deploys_this: 1 })]), true);

// Beş dilde metin: sayı, karşılaştırma, çıplak undefined yok; ücretsizde TEK sakin satır, ücretlide yok.
for (const lang of DIGEST_LANGS) {
  const c = weeklyDigestCopy({ lang, firstName: "Ada", rows: [row()], free: true, monthlyPrice: 9, panel: "https://deployvera.com" });
  assert.equal(c.lang, lang);
  assert.ok(c.subject && c.greeting && c.projects[0].lines.length === 2, lang);
  assert.ok(c.projects[0].lines[0].includes("42") && c.projects[0].lines[0].includes("30"), lang);
  assert.ok(c.upsell && c.upsell.url.startsWith("https://deployvera.com/clientarea/order?"), lang);
  assert.ok(c.upsell.url.includes("plan=") && !c.upsell.url.includes("discount"), lang);
  assert.ok(/9/.test(c.upsell.text), lang);
  const all = JSON.stringify(c);
  assert.ok(!/undefined|NaN|null/.test(all), lang);
  assert.ok(!/(only \d+ left|countdown|users)/i.test(all), lang);
  assert.equal(weeklyDigestCopy({ lang, rows: [row()], free: false, panel: "https://x" }).upsell, null);
}
// Fiyat yoksa fiyat yazılmaz; özel alan adı olan ücretsiz kullanıcıya satır yok; bilinmeyen dil en.
const noPrice = weeklyDigestCopy({ lang: "en", rows: [row()], free: true, monthlyPrice: null, panel: "https://x" });
assert.ok(!/per month/.test(noPrice.upsell.text));
assert.equal(weeklyDigestCopy({ lang: "en", rows: [row({ custom_domain: "a.com" })], free: true, panel: "https://x" }).upsell, null);
assert.equal(weeklyDigestCopy({ lang: "xx", rows: [row()], panel: "https://x" }).lang, "en");
// Önceki hafta 0 ise karşılaştırma yazılmaz; ziyaretçi 0 ise yalnız deploy satırı.
assert.ok(!weeklyDigestCopy({ lang: "en", rows: [row({ visitors_prev: 0 })], panel: "https://x" }).projects[0].lines[0].includes("last week"));
assert.deepEqual(weeklyDigestCopy({ lang: "en", rows: [row({ visitors_this: 0 })], panel: "https://x" }).projects[0].lines, ["2 successful deploys"]);
// İlk ziyaretçi: özel konu + özel satır + kimlik listesi.
const first = weeklyDigestCopy({ lang: "en", rows: [row({ first_visitors: true, visitors_this: 3, visitors_prev: 0 })], panel: "https://x" });
assert.match(first.subject, /first visitors/);
assert.match(first.projects[0].lines[0], /first visitors/);
assert.deepEqual(first.firstVisitorIds, ["d1"]);
// Etkinliği olmayan proje satır üretmez; çok proje -> çoğul konu.
const many = weeklyDigestCopy({ lang: "en", rows: [row(), row({ deployment_id: "d2", project_name: "b", visitors_this: 0, deploys_this: 0 })], panel: "https://x" });
assert.equal(many.projects.length, 1);

// Şablon: HTML kaçışı, abonelikten çıkma, ücretli kullanıcıda satın alma bağlantısı yok.
const mail = weeklyDigestTemplate({ name: "Ada <b>", lang: "tr", rows: [row({ project_name: "<script>x</script>" })], free: true, monthlyPrice: 9, unsubscribeUrl: "https://deployvera.com/u?x=1" });
assert.ok(!mail.html.includes("<script>") && mail.html.includes("https://deployvera.com/u?x=1") && mail.text.includes("https://deployvera.com/u?x=1"));
assert.ok(mail.text.includes("/clientarea/order?"));
const paid = weeklyDigestTemplate({ name: "Ada", lang: "en", rows: [row()], free: false });
assert.ok(!paid.text.includes("/clientarea/order") && !paid.html.includes("/clientarea/order"));

// Döngü (sahte veritabanı): kapalı/pencere dışı hiçbir şey çalıştırmaz.
const calls = [];
const mkDb = (claimRows, dataByUser) => {
  const db = async (strings, ...v) => {
    const q = strings.join("?");
    calls.push(q);
    if (q.includes("claim_weekly_app_digests")) { assert.equal(v[0], "2026-W50"); return claimRows; }
    if (q.includes("weekly_app_digest_data")) return dataByUser[v[0]] || [];
    return [];
  };
  return db;
};
const now = new Date("2026-12-08T09:00:00Z");
const never = () => { throw new Error("must not run"); };
assert.deepEqual(await deliverWeeklyDigests({ db: never, now, config: { ...cfg, enabled: false } }), { claimed: 0, sent: 0, skipped: 0 });
assert.deepEqual(await deliverWeeklyDigests({ db: never, now: new Date("2026-12-07T06:00:00Z"), config: cfg }), { claimed: 0, sent: 0, skipped: 0 });

const rec = (id, free = true) => ({ recipient_id: id, recipient_email: `${id}@x.dev`, recipient_name: id, recipient_language: "de", on_free_plan: free });
const sentTo = [];
const db = mkDb([rec("active"), rec("idle"), rec("blocked"), rec("nodomain"), rec("paid", false)], {
  active: [row({ first_visitors: true, visitors_this: 5 })],
  idle: [row({ visitors_this: 0, deploys_this: 0 })],
  blocked: [row()], nodomain: [row()], paid: [row()],
});
const result = await deliverWeeklyDigests({
  db, now, config: cfg,
  checkDomain: async (e) => ({ ok: !e.startsWith("nodomain") }),
  isSuppressed: async (e) => e.startsWith("blocked"),
  loadContext: async () => ({ monthlyPrice: 9 }),
  send: async (a) => { sentTo.push(a); return { delivered: true, firstVisitorIds: a.userId === "active" ? ["d1"] : [] }; },
  logger: { warn() {} },
});
assert.deepEqual(result, { claimed: 5, sent: 2, skipped: 1 });
assert.deepEqual(sentTo.map((a) => a.userId), ["active", "paid"]);
assert.equal(sentTo[0].monthlyPrice, 9);
assert.equal(sentTo[1].monthlyPrice, null); // ücretli planda fiyat bile okunmaz
assert.equal(sentTo[0].free, true);
assert.equal(calls.filter((q) => q.includes("record_weekly_app_digest_result")).length, 5);
console.log("weekly-digest smoke ok");
// email-outbox kaydı (recordFailedAttempt/recordSuppressedSkip) arka planda havuz açabilir; süreç açık kalmasın.
process.exit(0);

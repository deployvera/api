import assert from "node:assert/strict";
import { acceptRetentionOffer, retentionOfferConfig, retentionOfferFor, RetentionOfferError } from "./retention-offer.js";
import { PaddleError, applySubscriptionDiscount, createDiscount } from "./paddle.js";

const env = { PADDLE_ENABLED: "true", PADDLE_ENV: "live", PADDLE_API_KEY: "pdl_live_x", PADDLE_CLIENT_TOKEN: "live_x", PADDLE_RETENTION_DISCOUNT_ID: "dsc_01abc" };
const service = { id: "11111111-1111-1111-1111-111111111111", status: "ACTIVE", paddle_subscription_id: "sub_01abc", is_sandbox: false, cancel_scheduled_at: null };

// Veritabanı: used / claimed durumları ve çağrı kaydı.
function fakeDb({ used = false, claimed = true } = {}) {
  const calls = [];
  const db = async (strings) => {
    const text = strings.join("?");
    calls.push(text.trim().split("(")[0].replace("SELECT ", ""));
    if (text.includes("retention_offer_used")) return [{ used }];
    if (text.includes("retention_offer_claim")) return [{ claimed }];
    return [{}];
  };
  db.calls = calls;
  return db;
}

// Yapılandırma: kimlik yoksa/biçim bozuksa teklif yok.
assert.equal(retentionOfferConfig({}), null);
assert.equal(retentionOfferConfig({ PADDLE_RETENTION_DISCOUNT_ID: "abc" }), null);
assert.deepEqual(retentionOfferConfig(env), { discountId: "dsc_01abc", percent: 10, intervals: 3 });

// Uygunluk: aktif, Paddle'lı, canlı, iptali planlı değil, daha önce kullanılmamış.
assert.deepEqual(await retentionOfferFor(service, "u1", { env, db: fakeDb() }), { available: true, percent: 10, intervals: 3 });
for (const [label, svc, e, d] of [
  ["kimlik yok", service, { ...env, PADDLE_RETENTION_DISCOUNT_ID: "" }, fakeDb()],
  ["sandbox", { ...service, is_sandbox: true }, env, fakeDb()],
  ["Paddle aboneliği yok", { ...service, paddle_subscription_id: null }, env, fakeDb()],
  ["askıda", { ...service, status: "SUSPENDED" }, env, fakeDb()],
  ["iptal planlı", { ...service, cancel_scheduled_at: "2027-01-07T00:00:00Z" }, env, fakeDb()],
  ["daha önce kullanılmış", service, env, fakeDb({ used: true })],
]) assert.deepEqual(await retentionOfferFor(svc, "u1", { env: e, db: d }), { available: false }, label);

// Kabul: hak ayrılır, Paddle'a doğru kimliklerle gider, onaylanır.
let applied = null;
const okDb = fakeDb();
const result = await acceptRetentionOffer(service, "u1", { env, db: okDb, apply: async (sub, dsc) => { applied = { sub, dsc }; } });
assert.deepEqual(result, { applied: true, percent: 10, intervals: 3 });
assert.deepEqual(applied, { sub: "sub_01abc", dsc: "dsc_01abc" });
assert.ok(okDb.calls.some((c) => c.includes("retention_offer_confirm")));

// Paddle hata verirse hak geri bırakılır ve hata iletilir.
const failDb = fakeDb();
await assert.rejects(() => acceptRetentionOffer(service, "u1", { env, db: failDb, apply: async () => { throw new PaddleError("x", "hata"); } }), PaddleError);
assert.ok(failDb.calls.some((c) => c.includes("retention_offer_release")));
assert.ok(!failDb.calls.some((c) => c.includes("retention_offer_confirm")));

// Başka istek hakkı aldıysa (çift tıklama): Paddle'a hiç gitmez.
let hit = 0;
await assert.rejects(() => acceptRetentionOffer(service, "u1", { env, db: fakeDb({ claimed: false }), apply: async () => { hit += 1; } }), RetentionOfferError);
assert.equal(hit, 0);

// Paddle çağrıları: doğru uç/gövde, geçersiz kimlik reddi, indirim kodla kullanılamaz ve bir sonraki dönemden başlar.
const sent = [];
const fetchImpl = async (url, init) => { sent.push({ url: String(url), init }); return { ok: true, status: 200, text: async () => JSON.stringify({ data: { id: "dsc_01new", status: "active" } }) }; };
await createDiscount({ description: "t", percent: 10, intervals: 3 }, { env, fetchImpl });
assert.match(sent[0].url, /\/discounts$/);
assert.deepEqual(JSON.parse(sent[0].init.body), { description: "t", type: "percentage", amount: "10", enabled_for_checkout: false, recur: true, maximum_recurring_intervals: 3 });
await applySubscriptionDiscount("sub_01abc", "dsc_01abc", { env, fetchImpl });
assert.match(sent[1].url, /\/subscriptions\/sub_01abc$/);
assert.equal(sent[1].init.method, "PATCH");
assert.deepEqual(JSON.parse(sent[1].init.body), { discount: { id: "dsc_01abc", effective_from: "next_billing_period" } });
await assert.rejects(() => createDiscount({ description: "t", percent: 100, intervals: 3 }, { env, fetchImpl }), PaddleError);
await assert.rejects(() => applySubscriptionDiscount("../x", "dsc_01abc", { env, fetchImpl }), PaddleError);
await assert.rejects(() => applySubscriptionDiscount("sub_01abc", "x", { env, fetchImpl }), PaddleError);

console.log("✓ iptal teklifi: uygunluk, tek hak, Paddle hatasında geri bırakma, indirim bir sonraki dönemden");

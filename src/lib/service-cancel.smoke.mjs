import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { cancelPaddleSubscriptionForService } from "./service-cancel.js";
import { PaddleError, cancelSubscription } from "./paddle.js";

const env = { PADDLE_ENABLED: "true", PADDLE_ENV: "live", PADDLE_API_KEY: "pdl_live_x", PADDLE_CLIENT_TOKEN: "live_x" };
const active = { status: "ACTIVE", paddle_subscription_id: "sub_01abc", is_sandbox: false, period_ends_at: "2027-01-07T00:00:00Z" };
const marks = [];
const db = (strings, ...values) => { marks.push(values); return Promise.resolve([{}]); };

// ACTIVE: Paddle'da dönem sonunda iptal, yerelde planlanan iptal işaretlenir; yerel hizmet kapanmaz.
let call = null;
const ok = async (id, options) => { call = { id, options }; return { scheduled_change: { action: "cancel", effective_at: "2027-01-07T00:00:00Z" } }; };
const done = await cancelPaddleSubscriptionForService(active, { env, db, cancel: ok });
assert.deepEqual(done, { scheduled: true, effectiveAt: "2027-01-07T00:00:00Z" });
assert.equal(call.id, "sub_01abc");
assert.equal(call.options.effectiveFrom, "next_billing_period");
assert.deepEqual(marks[0], ["sub_01abc", "2027-01-07T00:00:00Z"]);

// Askıda hizmet: hemen iptal, yerel kapatma çağırana kalır.
call = null;
const susp = await cancelPaddleSubscriptionForService({ ...active, status: "SUSPENDED" }, { env, db, cancel: ok });
assert.deepEqual(susp, { scheduled: false, canceledAtPaddle: true });
assert.equal(call.options.effectiveFrom, "immediately");

// Paddle hata verirse fırlatır: yerel iptal yapılmamalı (kart çekilmeye devam etmesin).
const fail = async () => { throw new PaddleError("forbidden", "yetki yok", { status: 403 }); };
await assert.rejects(() => cancelPaddleSubscriptionForService(active, { env, db, cancel: fail }), PaddleError);
// Zaten iptal edilmişse yerelde kapatmak güvenli.
const gone = async () => { throw new PaddleError("subscription_update_when_canceled", "iptal", { status: 400, code: "subscription_update_when_canceled" }); };
assert.deepEqual(await cancelPaddleSubscriptionForService({ ...active, status: "SUSPENDED" }, { env, db, cancel: gone }), { scheduled: false, canceledAtPaddle: true });
// İkinci tıklama: zaten planlıysa Paddle'a tekrar gitmez.
let hits = 0;
const again = await cancelPaddleSubscriptionForService({ ...active, cancel_scheduled_at: "2027-01-07T00:00:00Z" }, { env, db, cancel: async () => { hits += 1; } });
assert.equal(again.alreadyScheduled, true); assert.equal(hits, 0);
// Paddle aboneliği olmayan / sandbox / Paddle kapalı: Paddle çağrılmaz.
for (const [svc, e] of [[{ status: "ACTIVE" }, env], [{ ...active, is_sandbox: true }, env], [active, {}]]) {
  hits = 0;
  assert.deepEqual(await cancelPaddleSubscriptionForService(svc, { env: e, db, cancel: async () => { hits += 1; } }), { scheduled: false, canceledAtPaddle: false });
  assert.equal(hits, 0);
}

// Paddle API çağrısı: doğru uç ve gövde, geçersiz kimlik reddedilir.
let request = null;
const fetchImpl = async (url, init) => { request = { url: String(url), init }; return { ok: true, status: 200, text: async () => JSON.stringify({ data: { id: "sub_01abc" } }) }; };
await cancelSubscription("sub_01abc", { env, fetchImpl });
assert.match(request.url, /\/subscriptions\/sub_01abc\/cancel$/);
assert.deepEqual(JSON.parse(request.init.body), { effective_from: "next_billing_period" });
await assert.rejects(() => cancelSubscription("../x", { env, fetchImpl }), /abonelik kimliği/);
await assert.rejects(() => cancelSubscription("sub_01abc", { env, fetchImpl, effectiveFrom: "tomorrow" }), /Geçersiz iptal/);

// Rota ve silme/temizleme yolları Paddle iptalini yerel iptalden önce çağırır.
const index = appSource;
const route = index.slice(index.indexOf('router.post("/services/:id/cancel"'), index.indexOf('router.delete("/services/:id"'));
assert.ok(route.indexOf("cancelPaddleSubscriptionForService") < route.indexOf("await cancelService("), "Paddle önce");
const del = index.slice(index.indexOf('router.delete("/services/:id"'), index.indexOf('router.delete("/services/:id"') + 1500);
assert.ok(del.indexOf("cancelPaddleSubscriptionForService") < del.indexOf("cancelService("), "silmede de Paddle önce");
const purge = await readFile(new URL("./suspended-account-purge.js", import.meta.url), "utf8");
assert.match(purge, /cancelPaddleSubscriptionForService/);
const sql = await readFile(new URL("../../db/227_paddle_scheduled_cancel.sql", import.meta.url), "utf8");
assert.match(sql, /GRANT EXECUTE ON FUNCTION paddle_mark_scheduled_cancel\(text, timestamptz\) TO hosting_app;/);
console.log("✓ servis iptali: Paddle önce, hata yerel kaydı değiştirmez, tekrar tıklama güvenli");

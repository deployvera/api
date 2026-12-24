import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mapAdjustment, recordPaddleAdjustment, syncPaddleAdjustments } from "./paddle-transactions.js";
import { createFullRefund } from "./paddle.js";

const refund = {
  id: "adj_01hvgf2s84dr6reszzg29zbvcm", action: "refund", type: "partial", transaction_id: "txn_01hvcc93znj3mpqt1tenkjb04y",
  reason: "error", currency_code: "USD", status: "pending_approval", created_at: "2024-04-15T08:48:20.239695Z",
  totals: { subtotal: "92", tax: "8", total: "100", fee: "5", earnings: "87", currency_code: "USD" },
  payout_totals: { subtotal: "92", tax: "8", total: "100", fee: "5", earnings: "87", currency_code: "USD" },
};
const mapped = mapAdjustment(refund);
assert.equal(mapped.adjustment_id, refund.id);
assert.equal(mapped.total, 1);
assert.equal(mapped.tax, 0.08);
assert.equal(mapped.payout_earnings, 0.87);
assert.equal(mapped.status, "pending_approval");
assert.equal(mapped.is_sandbox, false);
assert.equal(mapAdjustment({ ...refund, payout_totals: null }).payout_earnings, null, "payout yoksa null (gelir tahmine düşer)");

// Yazma: JSON metin olarak gider, sonuç aynen döner.
let seen = null;
const db = (strings, ...values) => { seen = { sql: strings.join("?"), values }; return Promise.resolve([{ result: "refunded" }]); };
assert.equal(await recordPaddleAdjustment(refund, { db }), "refunded");
assert.match(seen.sql, /::text::jsonb/);
assert.equal(JSON.parse(seen.values[0]).transaction_id, refund.transaction_id);

// Senkron: sayfalı, biri hata verir; diğerleri etkilenmez.
const env = { PADDLE_ENABLED: "true", PADDLE_ENV: "live", PADDLE_API_KEY: "pdl_live_x", PADDLE_CLIENT_TOKEN: "live_x" };
const pages = [
  { data: [refund, { ...refund, id: "adj_bad" }], meta: { pagination: { has_more: true } } },
  { data: [{ ...refund, id: "adj_second" }], meta: { pagination: { has_more: false } } },
];
const urls = [];
const fetchImpl = async (url) => { urls.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify(pages.shift()) }; };
let n = 0;
const flaky = (strings, ...values) => {
  n += 1;
  if (JSON.parse(values[0]).adjustment_id === "adj_bad") return Promise.reject(new Error("boom"));
  return Promise.resolve([{ result: n === 1 ? "refunded" : "recorded" }]);
};
const summary = await syncPaddleAdjustments({ db: flaky, env, fetchImpl, logger: { warn() {} } });
assert.deepEqual(summary, { skipped: false, fetched: 3, refunded: 1, recorded: 1, failed: 1 });
assert.match(urls[0], /\/adjustments\?/);
assert.match(urls[1], /after=adj_bad/);
assert.equal((await syncPaddleAdjustments({ db: flaky, env: {}, fetchImpl })).skipped, true);

// İade talebi: tam iade, doğru gövde, geçersiz kimlik reddedilir.
let request = null;
const post = async (url, init) => { request = { url: String(url), init }; return { ok: true, status: 201, text: async () => JSON.stringify({ data: { id: "adj_01new", status: "pending_approval" } }) }; };
const created = await createFullRefund("txn_01abc", "Müşteri talebi", { env, fetchImpl: post });
assert.equal(created.id, "adj_01new");
assert.equal(request.init.method, "POST");
assert.deepEqual(JSON.parse(request.init.body), { action: "refund", type: "full", transaction_id: "txn_01abc", reason: "Müşteri talebi" });
await assert.rejects(() => createFullRefund("../x", "r", { env, fetchImpl: post }), /işlem kimliği/);

// Admin iadesi Paddle ödemesinde Paddle'dan geçer; yerelde doğrudan REFUNDED yapmaz.
const admin = await readFile(new URL("./admin.js", import.meta.url), "utf8");
const body = admin.slice(admin.indexOf("export async function refundInvoice"), admin.indexOf("export const listLogins"));
assert.ok(body.indexOf("admin_invoice_paddle_transaction") < body.indexOf("admin_refund_invoice"), "Paddle dalı yerel iadeden önce");
assert.match(body, /createFullRefund/);

// Migration sözleşmesi.
const sql = await readFile(new URL("../../db/225_paddle_adjustments.sql", import.meta.url), "utf8");
const code = sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
assert.match(code, /CREATE TABLE IF NOT EXISTS paddle_adjustments/);
assert.match(code, /REVOKE ALL ON TABLE paddle_adjustments FROM PUBLIC, hosting_app;/);
assert.match(code, /GRANT EXECUTE ON FUNCTION paddle_upsert_adjustment\(jsonb\) TO hosting_app;/);
assert.match(code, /GRANT EXECUTE ON FUNCTION admin_invoice_paddle_transaction\(uuid\) TO hosting_app;/);
assert.match(code, /v_status = 'approved'/, "yalnız onaylı iade faturayı kapatır");
assert.match(code, /NOT v_sandbox/, "sandbox iadesi canlı faturayı kapatmaz");
assert.match(code, /DROP FUNCTION IF EXISTS admin_revenue_months_net\(integer\);/);
assert.ok(!/\bDELETE\s+FROM\b|\bTRUNCATE\b/i.test(code), "satır silme yok");
console.log("✓ paddle iadeleri: eşleme, yazma, senkron, iade talebi ve migration sözleşmesi");

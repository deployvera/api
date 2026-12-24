import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mapTransaction, recordPaddleTransaction, syncPaddleTransactions } from "./paddle-transactions.js";

// Canlı Paddle işlemi (TRY, %49 indirim, USD ödeme) — ekran görüntüsündeki rakamlar.
const live = {
  id: "txn_01hvcc93znj3mpqt1tenkjb05z", status: "completed", origin: "web", invoice_id: "inv_01m98c1eykwpgpexc7ttfpx7n3",
  invoice_number: "59443-10001", customer_id: "ctm_1", subscription_id: "sub_1", currency_code: "TRY",
  billed_at: "2026-12-07T13:45:37.640461Z",
  details: {
    totals: { grand_total: "137190", tax: "22865", discount: "109842", fee: "9411", earnings: "104914", currency_code: "TRY" },
    payout_totals: { currency_code: "USD", earnings: "1995" },
  },
  payments: [{ status: "captured", captured_at: "2026-12-07T13:45:37.378499Z" }],
};
const mapped = mapTransaction(live);
assert.equal(mapped.total, 1371.9);
assert.equal(mapped.tax, 228.65);
assert.equal(mapped.discount, 1098.42);
assert.equal(mapped.fee, 94.11);
assert.equal(mapped.earnings, 1049.14);
assert.equal(mapped.payout_currency, "USD");
assert.equal(mapped.payout_earnings, 19.95);
assert.equal(mapped.paddle_invoice_number, "59443-10001");
assert.equal(mapped.completed_at, "2026-12-07T13:45:37.378499Z");
assert.equal(mapped.is_sandbox, false);

// Komisyon/kazanç henüz yoksa null (0 değil): gelir hesabı tahmine düşer.
const pending = mapTransaction({ id: "txn_01x", status: "completed", currency_code: "USD", details: { totals: { grand_total: "1000", tax: "0" } } });
assert.equal(pending.fee, null);
assert.equal(pending.earnings, null);
assert.equal(pending.payout_earnings, null);

// Yazma: JSON metin olarak gider (çift kodlama yok) ve sonuç aynen döner.
let seen = null;
const db = (strings, ...values) => { seen = { sql: strings.join("?"), values }; return Promise.resolve([{ result: "linked" }]); };
assert.equal(await recordPaddleTransaction(live, { db }), "linked");
assert.match(seen.sql, /::text::jsonb/);
assert.equal(JSON.parse(seen.values[0]).transaction_id, live.id);

// Senkron: iki sayfa, biri hata verir; diğerleri etkilenmez.
const env = { PADDLE_ENABLED: "true", PADDLE_ENV: "live", PADDLE_API_KEY: "pdl_live_x", PADDLE_CLIENT_TOKEN: "live_x" };
const pages = [
  { data: [live, { ...live, id: "txn_bad" }], meta: { pagination: { has_more: true } } },
  { data: [{ ...live, id: "txn_01m98second" }], meta: { pagination: { has_more: false } } },
];
const urls = [];
const fetchImpl = async (url) => { urls.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify(pages.shift()) }; };
let calls = 0;
const flaky = (strings, ...values) => {
  calls += 1;
  if (JSON.parse(values[0]).transaction_id === "txn_bad") return Promise.reject(new Error("boom"));
  return Promise.resolve([{ result: calls === 1 ? "linked" : "unlinked" }]);
};
const summary = await syncPaddleTransactions({ db: flaky, env, fetchImpl, logger: { warn() {} } });
assert.deepEqual(summary, { skipped: false, fetched: 3, linked: 1, unlinked: 1, failed: 1 });
assert.match(urls[0], /status=completed/);
assert.match(urls[1], /after=txn_bad/, "ikinci sayfa son işlem kimliğinden devam eder");
assert.equal((await syncPaddleTransactions({ db: flaky, env: {}, fetchImpl })).skipped, true, "Paddle kapalıysa hiçbir şey çağrılmaz");

// Migration sözleşmesi.
const sql = await readFile(new URL("../../db/223_paddle_transactions.sql", import.meta.url), "utf8");
const code = sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
assert.match(code, /CREATE TABLE IF NOT EXISTS paddle_transactions/);
assert.match(code, /REVOKE ALL ON TABLE paddle_transactions FROM PUBLIC, hosting_app;/);
assert.match(code, /GRANT EXECUTE ON FUNCTION paddle_upsert_transaction\(jsonb\) TO hosting_app;/);
assert.match(code, /AND status = 'PAID'/, "yalnız ödenmiş faturada tutar güncellenir");
assert.match(code, /NOT v_sandbox/, "sandbox işlemleri canlı faturayı değiştirmez");
assert.match(code, /DROP FUNCTION IF EXISTS admin_revenue_months_net\(integer\);/);
assert.match(code, /payout_earnings/);
assert.ok(!/\bDELETE\s+FROM\b|\bTRUNCATE\b/i.test(code), "satır silme yok");
console.log("✓ paddle işlemleri: eşleme, yazma, sayfalı senkron ve migration sözleşmesi");

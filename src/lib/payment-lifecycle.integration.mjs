import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// This suite never charges a card: only a loopback test DB and signed,
// simulated provider responses are allowed.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Local test database required");
}
process.env.IYZICO_API_KEY = "lifecycle-test-key";
process.env.IYZICO_SECRET_KEY = "lifecycle-test-secret";
process.env.IYZICO_BASE_URL = "https://payments.example.test";
process.env.PAYMENTS_ENABLED = "false";
process.env.SMTP_HOST = "";

const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const { completeIyzicoCheckout, startIyzicoPayment } = await import("./invoices.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const originalFetch = global.fetch;
const replies = new Map();
const users = [];
let providerCalls = 0;
global.fetch = async (url, options) => {
  assert.equal(String(url), "https://payments.example.test/payment/iyzipos/checkoutform/auth/ecom/detail");
  providerCalls++;
  const reply = replies.get(JSON.parse(options.body).token);
  assert.ok(reply, "Unexpected provider request");
  return Response.json(reply);
};

async function fixture() {
  const [user] = await owner`INSERT INTO users (email, password, status, email_verified)
    VALUES (${`payment-${crypto.randomUUID()}@example.test`}, 'test-only', 'ACTIVE', true) RETURNING id`;
  users.push(user.id);
  const [service] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle,
    unit_price, cpu_limit, memory_mb, disk_gb, app_quota)
    VALUES (${user.id}, 'container-basic', 'PENDING', 'MONTHLY', 100, 1, 512, 5, 1) RETURNING id`;
  const [invoice] = await owner`SELECT * FROM invoice_create_for_service(
    ${service.id}, 'Payment lifecycle test', 100, 20, 7, NOW(), NOW() + interval '1 month')`;
  return { user, service, invoice, conversation: crypto.randomUUID(), token: crypto.randomUUID() };
}

async function activate(f) {
  await sql`SELECT payment_attempt_reserve(${f.invoice.id}, ${f.user.id}, ${f.conversation})`;
  f.hash = crypto.createHash("sha256").update(f.token).digest("hex");
  await sql`SELECT payment_attempt_activate(${f.conversation}, ${f.hash}, 'unused-test-checkout-url')`;
}

function respond(f, changes = {}) {
  const reply = { status: "success", paymentStatus: "SUCCESS", fraudStatus: 1,
    paymentId: `test-${f.conversation}`, currency: "TRY", basketId: f.invoice.id,
    conversationId: f.conversation, paidPrice: "120.00", price: "120.00", token: f.token,
    itemTransactions: [{ paymentTransactionId: `transaction-${f.conversation}` }], ...changes };
  const fields = [reply.paymentStatus, reply.paymentId, reply.currency, reply.basketId,
    reply.conversationId, String(Number(reply.paidPrice)), String(Number(reply.price)), reply.token];
  reply.signature = crypto.createHmac("sha256", process.env.IYZICO_SECRET_KEY)
    .update(fields.join(":")).digest("hex");
  replies.set(f.token, reply);
  return reply;
}

async function state(f) {
  const [row] = await owner`SELECT i.status AS invoice_status, s.status AS service_status,
    s.period_ends_at, (SELECT count(*)::int FROM payments WHERE invoice_id = i.id) AS payment_count
    FROM invoices i JOIN services s ON s.id = i.service_id WHERE i.id = ${f.invoice.id}`;
  return row;
}

try {
  const gated = await fixture();
  await assert.rejects(() => startIyzicoPayment(gated.user.id, gated.invoice.id), { code: "AGREEMENTS_REQUIRED" });
  await assert.rejects(() => startIyzicoPayment(gated.user.id, gated.invoice.id, { agreementsAccepted: true }), { code: "PAYMENTS_DISABLED" });
  assert.equal(providerCalls, 0, "Disabled checkout must not contact provider");
  console.log("✓ disabled checkout and missing consent cannot start a payment");

  const parallel = await fixture();
  const reservations = await Promise.allSettled([
    sql`SELECT payment_attempt_reserve(${parallel.invoice.id}, ${parallel.user.id}, ${parallel.conversation})`,
    sql`SELECT payment_attempt_reserve(${parallel.invoice.id}, ${parallel.user.id}, ${crypto.randomUUID()})`,
  ]);
  assert.equal(reservations.filter(r => r.status === "fulfilled").length, 1);
  assert.match(reservations.find(r => r.status === "rejected").reason.message, /PAYMENT_ATTEMPT_ACTIVE/);
  console.log("✓ concurrent checkout reservations allow only one initialization");

  for (const [changes, code] of [[{ paidPrice: "121" }, "PAYMENT_AMOUNT_MISMATCH"],
    [{ currency: "EUR" }, "PAYMENT_AMOUNT_MISMATCH"]]) {
    const f = await fixture(); await activate(f); respond(f, changes);
    await assert.rejects(() => completeIyzicoCheckout(f.token), { code });
    assert.equal((await state(f)).payment_count, 0);
    assert.equal((await state(f)).service_status, "PENDING");
  }
  const invalid = await fixture(); await activate(invalid);
  respond(invalid).signature = "00".repeat(32);
  await assert.rejects(() => completeIyzicoCheckout(invalid.token), { code: "SIGNATURE_INVALID" });
  assert.equal((await state(invalid)).invoice_status, "UNPAID");
  console.log("✓ wrong amount, currency or signature cannot activate a service");

  const failed = await fixture(); await activate(failed); respond(failed, { paymentStatus: "FAILURE", fraudStatus: -1 });
  assert.equal((await completeIyzicoCheckout(failed.token)).succeeded, false);
  assert.equal((await state(failed)).payment_count, 0);
  assert.equal((await state(failed)).service_status, "PENDING");
  console.log("✓ failed card payment leaves invoice unpaid and service pending");

  const review = await fixture(); await activate(review); respond(review, { fraudStatus: 0 });
  assert.equal((await completeIyzicoCheckout(review.token)).review, true);
  assert.equal((await state(review)).service_status, "PENDING");
  const [existing] = await sql`SELECT * FROM payment_attempt_reserve(${review.invoice.id}, ${review.user.id}, ${crypto.randomUUID()})`;
  assert.equal(existing.status, "REVIEW");
  assert.equal(existing.conversation_id, review.conversation);
  respond(review, { fraudStatus: 1 });
  await completeIyzicoCheckout(review.token);
  assert.equal((await state(review)).service_status, "ACTIVE");
  console.log("✓ fraud review blocks a new checkout and activates only after approval");

  const paid = await fixture(); await activate(paid); respond(paid);
  await Promise.all([completeIyzicoCheckout(paid.token), completeIyzicoCheckout(paid.token)]);
  const firstState = await state(paid);
  assert.equal(firstState.invoice_status, "PAID");
  assert.equal(firstState.service_status, "ACTIVE");
  assert.equal(firstState.payment_count, 1);
  await completeIyzicoCheckout(paid.token);
  assert.deepEqual(await state(paid), firstState);
  await owner`SELECT admin_refund_invoice(${paid.invoice.id})`;
  await completeIyzicoCheckout(paid.token);
  assert.equal((await state(paid)).invoice_status, "REFUNDED");
  const [payment] = await owner`SELECT status FROM payments WHERE invoice_id = ${paid.invoice.id}`;
  assert.equal(payment.status, "REFUNDED");
  console.log("✓ duplicate callback/webhook creates one payment; replay cannot undo recorded refund");
} finally {
  global.fetch = originalFetch;
  for (const id of users) {
    await owner`DELETE FROM payment_attempts WHERE user_id = ${id}`;
    await owner`DELETE FROM payments WHERE user_id = ${id}`;
    await owner`DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE user_id = ${id})`;
    await owner`DELETE FROM invoices WHERE user_id = ${id}`;
    await owner`DELETE FROM services WHERE user_id = ${id}`;
    await owner`DELETE FROM users WHERE id = ${id}`;
  }
  await Promise.all([owner.end(), sql.end(), redis.quit()]);
}

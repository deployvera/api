import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Disposable local database required");
}

const { default: sql } = await import("../config/db.js");
const { processPaddleWebhook, hasPaddleSubscriptionAccess } = await import("./paddle-billing.js");

const owner = postgres({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  username: process.env.DB_OWNER || "tiramisu",
  password: process.env.DB_OWNER_PASSWORD,
  database: process.env.DB_NAME,
});

const tag = crypto.randomUUID().slice(0, 8);
const secret = "pdl_ntfset_integration_secret";
const env = {
  PADDLE_ENABLED: "true",
  PADDLE_ENV: "sandbox",
  PADDLE_WEBHOOK_SECRET: secret,
  PADDLE_PRICE_STARTER_PRODUCT_ID: `pro_basic_${tag}`,
  PADDLE_PRICE_STARTER_MONTHLY_ID: `pri_basic_m_${tag}`,
  PADDLE_PRICE_STARTER_YEARLY_ID: `pri_basic_y_${tag}`,
};

function sign(raw) {
  const ts = Math.floor(Date.now() / 1000);
  const h1 = crypto.createHmac("sha256", secret).update(`${ts}:${raw}`).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

let userId;
const stoppedCalls = [];

try {
  const [user] = await owner`
    INSERT INTO users (email, password, role, status, email_verified, name, surname)
    VALUES (${`paddle-${tag}@example.test`}, 'fixture', 'user', 'ACTIVE', true, 'Ada', 'Lovelace')
    RETURNING id
  `;
  userId = user.id;

  const sendEvent = (event) => {
    const raw = JSON.stringify(event);
    return processPaddleWebhook(
      { rawBody: Buffer.from(raw, "utf8"), signature: sign(raw) },
      {
        env,
        db: sql,
        stopDeployments: async (uid, sid) => { stoppedCalls.push(["dep", uid, sid]); },
        stopDatabases: async (uid, sid) => { stoppedCalls.push(["db", uid, sid]); },
        logger: { warn: () => {}, error: () => {} },
      },
    );
  };

  // 1) subscription.created (trialing) -> creates ACTIVE PADDLE service & paddle_subscriptions row.
  const subId = `sub_${tag}`;
  const cusId = `ctm_${tag}`;
  const t1 = "2026-11-20T12:00:00Z";
  const created = await sendEvent({
    event_id: `evt_sub_create_${tag}`,
    event_type: "subscription.created",
    occurred_at: t1,
    data: {
      id: subId,
      customer_id: cusId,
      status: "trialing",
      currency_code: "USD",
      items: [{ price: { id: env.PADDLE_PRICE_STARTER_MONTHLY_ID, product_id: env.PADDLE_PRICE_STARTER_PRODUCT_ID, billing_cycle: { interval: "month" } } }],
      current_billing_period: { starts_at: t1, ends_at: "2026-11-27T12:00:00Z" },
      custom_data: { userId, planId: "container-basic", billingCycle: "MONTHLY", label: `Paddle Test ${tag}` },
    },
  });
  assert.equal(created.handled, true);
  assert.ok(created.outcome.service_id);

  // Duplicate event delivery is idempotent.
  const dup = await sendEvent({
    event_id: `evt_sub_create_${tag}`,
    event_type: "subscription.created",
    occurred_at: t1,
    data: { id: subId, customer_id: cusId, status: "canceled" },
  });
  assert.equal(dup.duplicate, true);

  // 2) transaction.completed ($0 trial/100% off discount) -> records PAID invoice + paddle payment.
  const txnId = `txn_${tag}`;
  const paidRes = await sendEvent({
    event_id: `evt_txn_${tag}`,
    event_type: "transaction.completed",
    occurred_at: "2026-11-20T12:01:00Z",
    data: {
      id: txnId,
      customer_id: cusId,
      subscription_id: subId,
      currency_code: "USD",
      details: { totals: { subtotal: "0", tax: "0", grand_total: "0", currency_code: "USD" } },
      items: [{ price: { id: env.PADDLE_PRICE_STARTER_MONTHLY_ID, product_id: env.PADDLE_PRICE_STARTER_PRODUCT_ID, billing_cycle: { interval: "month" } } }],
      billing_period: { starts_at: t1, ends_at: "2026-12-20T12:00:00Z" },
      custom_data: { userId, planId: "container-basic", billingCycle: "MONTHLY" },
    },
  });
  assert.equal(paidRes.outcome.newly_paid, true);

  // Replay of same transaction_id under a different event_id is still idempotent.
  const paidReplay = await sendEvent({
    event_id: `evt_txn_replay_${tag}`,
    event_type: "transaction.completed",
    occurred_at: "2026-11-20T12:01:05Z",
    data: {
      id: txnId,
      customer_id: cusId,
      subscription_id: subId,
      currency_code: "USD",
      details: { totals: { subtotal: "0", tax: "0", grand_total: "0", currency_code: "USD" } },
      custom_data: { userId },
    },
  });
  assert.equal(paidReplay.outcome.newly_paid, false);

  // 3) Scheduled cancellation keeps service ACTIVE until status becomes canceled.
  await sendEvent({
    event_id: `evt_sub_sched_${tag}`,
    event_type: "subscription.updated",
    occurred_at: "2026-11-20T12:05:00Z",
    data: {
      id: subId,
      customer_id: cusId,
      status: "active",
      currency_code: "USD",
      scheduled_change: { action: "cancel", effective_at: "2026-12-20T12:00:00Z" },
      items: [{ price: { id: env.PADDLE_PRICE_STARTER_MONTHLY_ID, product_id: env.PADDLE_PRICE_STARTER_PRODUCT_ID } }],
      current_billing_period: { starts_at: t1, ends_at: "2026-12-20T12:00:00Z" },
    },
  });
  const [svcAfterSched] = await owner`SELECT status, payment_provider FROM services WHERE id = ${created.outcome.service_id}`;
  assert.equal(svcAfterSched.status, "ACTIVE");
  assert.equal(svcAfterSched.payment_provider, "PADDLE");
  const [subAfterSched] = await owner`SELECT * FROM paddle_subscriptions WHERE subscription_id = ${subId}`;
  assert.equal(hasPaddleSubscriptionAccess(subAfterSched), true);
  assert.equal(subAfterSched.scheduled_change_action, "cancel");

  // billing_services_due skips Paddle-managed services.
  const dueRows = await sql`SELECT id FROM billing_services_due(3650)`;
  assert.ok(!dueRows.some((r) => r.id === created.outcome.service_id));

  // 4) Out-of-order older event does not overwrite newer state.
  const staleRes = await sendEvent({
    event_id: `evt_sub_old_${tag}`,
    event_type: "subscription.updated",
    occurred_at: "2026-11-20T11:50:00Z",
    data: { id: subId, customer_id: cusId, status: "paused", items: [] },
  });
  assert.equal(staleRes.outcome.stale, true);
  const [subAfterStale] = await owner`SELECT status FROM paddle_subscriptions WHERE subscription_id = ${subId}`;
  assert.equal(subAfterStale.status, "active");

  // 5) Immediate cancellation suspends service and stops deployments/DBs.
  await sendEvent({
    event_id: `evt_sub_cancel_${tag}`,
    event_type: "subscription.canceled",
    occurred_at: "2026-11-20T12:10:00Z",
    data: {
      id: subId,
      customer_id: cusId,
      status: "canceled",
      currency_code: "USD",
      items: [{ price: { id: env.PADDLE_PRICE_STARTER_MONTHLY_ID, product_id: env.PADDLE_PRICE_STARTER_PRODUCT_ID } }],
    },
  });
  const [svcAfterCancel] = await owner`SELECT status FROM services WHERE id = ${created.outcome.service_id}`;
  assert.equal(svcAfterCancel.status, "SUSPENDED");
  assert.equal(stoppedCalls.length, 2);

  // 6) Existing invoice payment: subscription.created before transaction.completed must reuse invoice service and mark invoice PAID.
  const [invSvc] = await owner`
    INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency, cpu_limit, memory_mb, disk_gb, app_quota)
    VALUES (${userId}, 'container-basic', 'PENDING', 'MONTHLY', 190, 'TRY', 1, 1024, 5, 3)
    RETURNING id
  `;
  const invNo = `DV-TEST-${tag}`;
  const [pendingInv] = await owner`
    INSERT INTO invoices (user_id, service_id, number, status, currency, subtotal, tax_rate, tax_amount, total, billing_kind, due_at)
    VALUES (${userId}, ${invSvc.id}, ${invNo}, 'UNPAID', 'TRY', 190, 0, 0, 190, 'INITIAL', NOW() + interval '1 day')
    RETURNING id
  `;
  const invSubId = `sub_inv_${tag}`;
  await sendEvent({
    event_id: `evt_inv_sub_${tag}`,
    event_type: "subscription.created",
    occurred_at: "2026-11-20T12:15:00Z",
    data: {
      id: invSubId,
      customer_id: cusId,
      status: "active",
      currency_code: "TRY",
      items: [{ price: { id: env.PADDLE_PRICE_STARTER_MONTHLY_ID, product_id: env.PADDLE_PRICE_STARTER_PRODUCT_ID, billing_cycle: { interval: "month" } } }],
      custom_data: { userId, planId: "container-basic", billingCycle: "MONTHLY", invoiceId: pendingInv.id },
    },
  });
  const invTxnRes = await sendEvent({
    event_id: `evt_inv_txn_${tag}`,
    event_type: "transaction.completed",
    occurred_at: "2026-11-20T12:15:02Z",
    data: {
      id: `txn_inv_${tag}`,
      customer_id: cusId,
      subscription_id: invSubId,
      currency_code: "TRY",
      details: { totals: { subtotal: "19000", tax: "0", grand_total: "19000", currency_code: "TRY" } },
      custom_data: { userId, planId: "container-basic", billingCycle: "MONTHLY", invoiceId: pendingInv.id },
    },
  });
  assert.equal(invTxnRes.outcome.newly_paid, true);
  assert.equal(invTxnRes.outcome.service_id, invSvc.id);
  assert.equal(paidInv.status, "PAID");
  assert.equal(activatedSvc.status, "ACTIVE");
  assert.equal(activatedSvc.payment_provider, "PADDLE");
  assert.equal(activatedSvc.paddle_subscription_id, invSubId);

  console.log("paddle-billing integration ok");
} finally {
  if (userId) {
    await owner`DELETE FROM payments WHERE user_id = ${userId}`.catch(() => {});
    await owner`DELETE FROM invoices WHERE user_id = ${userId}`.catch(() => {});
    await owner`DELETE FROM paddle_subscriptions WHERE user_id = ${userId}`.catch(() => {});
    await owner`DELETE FROM paddle_customers WHERE user_id = ${userId}`.catch(() => {});
    await owner`DELETE FROM services WHERE user_id = ${userId}`.catch(() => {});
    await owner`DELETE FROM users WHERE id = ${userId}`.catch(() => {});
  }
  await owner`DELETE FROM paddle_webhook_events WHERE event_id LIKE ${`%_${tag}`}`.catch(() => {});
  await sql.end({ timeout: 2 }).catch(() => {});
  await owner.end({ timeout: 2 }).catch(() => {});
}

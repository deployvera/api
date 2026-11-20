import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import {
  amountFromLowestDenomination,
  createCustomerPortalSession,
  envPaddlePriceMap,
  paddleApiBaseUrl,
  paddleEnvironment,
  PaddleError,
  PaddleWebhookAuthError,
  verifyWebhookSignature,
} from "./paddle.js";

// 1) Ortam seçimi asla sessizce varsayılana düşmemeli.
assert.throws(() => paddleEnvironment({}), { code: "PADDLE_ENV_INVALID" });
assert.throws(() => paddleEnvironment({ PADDLE_ENV: "staging" }), { code: "PADDLE_ENV_INVALID" });
assert.equal(paddleEnvironment({ PADDLE_ENV: "live" }), "live");
assert.equal(paddleEnvironment({ PADDLE_ENV: "sandbox" }), "sandbox");
assert.equal(paddleApiBaseUrl({ PADDLE_ENV: "live" }), "https://api.paddle.com");
assert.equal(paddleApiBaseUrl({ PADDLE_ENV: "sandbox" }), "https://sandbox-api.paddle.com");

// 2) Ham gövde üzerinde HMAC-SHA256 imza doğrulaması.
const secret = "pdl_ntfset_test_secret_123456";
const rawBody = JSON.stringify({ event_id: "evt_1", event_type: "transaction.completed" });
const now = 1_700_000_000;
const sig = (body, ts = now, key = secret) =>
  `ts=${ts};h1=${crypto.createHmac("sha256", key).update(`${ts}:${body}`).digest("hex")}`;

assert.equal(verifyWebhookSignature(Buffer.from(rawBody, "utf8"), secret, sig(rawBody), { nowSeconds: now }), true);
assert.throws(
  () => verifyWebhookSignature(rawBody, secret, sig(rawBody, now - 600), { nowSeconds: now }),
  PaddleWebhookAuthError,
);
assert.throws(
  () => verifyWebhookSignature(`${rawBody} `, secret, sig(rawBody), { nowSeconds: now }),
  { code: "PADDLE_SIGNATURE_INVALID" },
);
assert.throws(
  () => verifyWebhookSignature(rawBody, secret, "", { nowSeconds: now }),
  { code: "PADDLE_SIGNATURE_MISSING" },
);
assert.throws(
  () => verifyWebhookSignature({ parsed: true }, secret, sig(rawBody), { nowSeconds: now }),
  { code: "PADDLE_RAW_BODY_REQUIRED" },
);

// 3) Tutar dönüşümü ve abonelik erişim yardımcısı.
assert.equal(amountFromLowestDenomination("1000", "USD"), 10);
assert.equal(amountFromLowestDenomination("1999", "GBP"), 19.99);
assert.equal(amountFromLowestDenomination("1500", "JPY"), 1500);

assert.equal(hasPaddleSubscriptionAccess({ status: "active" }), true);
assert.equal(hasPaddleSubscriptionAccess({ status: "trialing" }), true);
assert.equal(hasPaddleSubscriptionAccess({ status: "active", scheduled_change_action: "cancel" }), true);
assert.equal(hasPaddleSubscriptionAccess({ status: "canceled" }), false);
assert.equal(hasPaddleSubscriptionAccess({ status: "paused" }), false);
assert.equal(hasPaddleSubscriptionAccess({ status: "past_due" }), true);
assert.equal(hasPaddleSubscriptionAccess({ status: "past_due" }, { revokeOnPastDue: true }), false);

// 4) Env fiyat eşlemesi ve müşteri portalı oturumu.
const priceMap = envPaddlePriceMap({
  PADDLE_PRICE_STARTER_PRODUCT_ID: "pro_1",
  PADDLE_PRICE_STARTER_MONTHLY_ID: "pri_m1",
  PADDLE_PRICE_STARTER_YEARLY_ID: "pri_y1",
});
assert.deepEqual(priceMap["container-basic"], {
  productId: "pro_1",
  monthlyPriceId: "pri_m1",
  yearlyPriceId: "pri_y1",
});

const portalCalls = [];
const portal = await createCustomerPortalSession("ctm_123", ["sub_1"], {
  env: { PADDLE_ENV: "live", PADDLE_API_KEY: "pdl_live_key" },
  fetchImpl: async (url, init) => {
    portalCalls.push({ url, init });
    return new Response(JSON.stringify({
      data: { id: "cpo_1", urls: { general: { overview: "https://customer-portal.paddle.com/cpo_1" } } },
    }), { status: 200 });
  },
});
assert.equal(portal.url, "https://customer-portal.paddle.com/cpo_1");
assert.equal(portalCalls[0].url, "https://api.paddle.com/customers/ctm_123/portal-sessions");
assert.throws(() => paddleEnvironment({}), PaddleError);

// 5) Webhook rotası express.json() öncesinde express.raw() olarak bağlanmalı.
const rawMount = indexSource.indexOf('app.use("/api/payments/paddle/webhook", express.raw(');
const jsonMount = indexSource.indexOf("app.use(express.json(");
assert.ok(rawMount > 0 && jsonMount > 0 && rawMount < jsonMount, "Paddle webhook raw parser must precede express.json()");

console.log("paddle smoke ok");

import assert from "node:assert/strict";
import crypto from "node:crypto";

// Modül import edilmeden ÖNCE ayarlanmalı: iyzico.js anahtarları modül
// yüklenirken bir kez okuyor (bkz. coolify.js'teki aynı desen).
process.env.IYZICO_API_KEY = "test-api-key";
process.env.IYZICO_SECRET_KEY = "test-secret-key";
process.env.IYZICO_BASE_URL = "https://sandbox-api.iyzipay.com";

const {
  trimPrice,
  verifyWebhookSignature,
  isConfigured,
  isSuccessfulPaymentResult,
  paymentResultStatus,
  checkoutInitializationMayHaveSucceeded,
} = await import("./iyzico.js");

assert.equal(isConfigured(), true);
console.log("✓ IYZICO_* ayarlıyken isConfigured() true");

// --- trimPrice: yanıt imzası tutarları sondaki sıfır olmadan bekliyor ---
assert.equal(trimPrice("120.00"), "120");
assert.equal(trimPrice("120.50"), "120.5");
assert.equal(trimPrice("120.55"), "120.55");
assert.equal(trimPrice(100), "100");
assert.equal(trimPrice("0.10"), "0.1");
assert.equal(trimPrice(null), "");
console.log("✓ trimPrice sondaki sıfırları temizliyor");

// --- webhook imzası: dokümandaki algoritmayla elle üretip doğrulayıcıya karşı test ---
const secretKey = process.env.IYZICO_SECRET_KEY;
const fields = {
  iyziEventType: "CHECKOUT_FORM_AUTH",
  iyziPaymentId: "123456789",
  token: "abc-token",
  paymentConversationId: "conv-1",
  status: "SUCCESS",
};
const message = `${secretKey}${fields.iyziEventType}${fields.iyziPaymentId}${fields.token}${fields.paymentConversationId}${fields.status}`;
const signature = crypto.createHmac("sha256", secretKey).update(message).digest("hex");

assert.equal(verifyWebhookSignature({ ...fields, signature }), true);

const flippedLastChar = signature.slice(0, -1) + (signature.at(-1) === "0" ? "1" : "0");
assert.equal(verifyWebhookSignature({ ...fields, signature: flippedLastChar }), false);
assert.equal(verifyWebhookSignature({ ...fields, status: "FAILURE", signature }), false);
assert.equal(verifyWebhookSignature({ ...fields, signature: undefined }), false);
console.log("✓ webhook imzası doğru üretilince geçiyor, herhangi bir alan değişince reddediliyor");

// API sorgusunun başarıyla tamamlanması, kartın başarılı tahsil edildiği
// anlamına gelmez. İki alan birlikte doğrulanmalı.
assert.equal(
  isSuccessfulPaymentResult({ status: "success", paymentStatus: "SUCCESS", fraudStatus: 1 }),
  true,
);
assert.equal(
  isSuccessfulPaymentResult({ status: "success", paymentStatus: "FAILURE", fraudStatus: 1 }),
  false,
);
assert.equal(
  isSuccessfulPaymentResult({ status: "failure", paymentStatus: "SUCCESS", fraudStatus: 1 }),
  false,
);
assert.equal(isSuccessfulPaymentResult({ status: "success" }), false);
assert.equal(paymentResultStatus({ status: "success", paymentStatus: "SUCCESS", fraudStatus: 0 }), "REVIEW");
assert.equal(paymentResultStatus({ status: "success", paymentStatus: "SUCCESS", fraudStatus: -1 }), "FAILED");
assert.equal(paymentResultStatus({ status: "success", paymentStatus: "SUCCESS" }), "REVIEW");
console.log("✓ yalnız SUCCESS + fraudStatus=1 tahsilat; fraudStatus=0 inceleme kabul ediliyor");

assert.equal(checkoutInitializationMayHaveSucceeded({ code: "NETWORK" }), true);
assert.equal(checkoutInitializationMayHaveSucceeded({ code: "HTTP", detail: { status: 503 } }), true);
assert.equal(checkoutInitializationMayHaveSucceeded({ code: "HTTP", detail: { status: 400 } }), false);
assert.equal(checkoutInitializationMayHaveSucceeded({ code: "INIT_FAILED" }), false);
assert.equal(checkoutInitializationMayHaveSucceeded(null, { token: "present" }), true);
console.log("✓ belirsiz ödeme başlatmaları yeniden deneme yerine incelemeye düşüyor");

console.log("✓ iyzico.js birim testleri tamam");

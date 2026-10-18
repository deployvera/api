import assert from "node:assert/strict";
import { idempotencyRequestHash, isValidIdempotencyKey } from "./idempotency.js";

assert.equal(isValidIdempotencyKey("request-12345678"), true);
assert.equal(isValidIdempotencyKey("short"), false);
assert.equal(isValidIdempotencyKey("bad key with spaces"), false);
assert.equal(isValidIdempotencyKey("x".repeat(129)), false);

assert.equal(
  idempotencyRequestHash({ b: 2, a: { y: true, x: 1 } }),
  idempotencyRequestHash({ a: { x: 1, y: true }, b: 2 }),
  "object key order must not change a request fingerprint",
);
assert.notEqual(
  idempotencyRequestHash({ invoiceId: "one" }),
  idempotencyRequestHash({ invoiceId: "two" }),
  "different requests must not share an idempotency fingerprint",
);
console.log("✓ idempotency key validation and canonical request fingerprints");

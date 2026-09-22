import assert from "node:assert/strict";

const check = (overrides) => shouldRejectBrowserOrigin({
  origin: "https://evil.apps.deployvera.com",
  method: "POST",
  path: "/api/refresh-token",
  allowed: false,
  ...overrides,
});

assert.equal(check({}), true);
assert.equal(check({ method: "DELETE", path: "/api/github" }), true);
assert.equal(check({ method: "OPTIONS" }), true);
assert.equal(check({ method: "GET" }), false);
assert.equal(check({ origin: undefined }), false);
assert.equal(check({ allowed: true }), false);
assert.equal(check({ path: "/api/payments/iyzico/callback" }), false);
assert.equal(check({ method: "GET", path: "/api/payments/iyzico/callback" }), false);

console.log("✓ browser origin policy smoke test passed");

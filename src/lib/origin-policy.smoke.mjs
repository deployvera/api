import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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

// Exercise the actual middleware: a successful OPTIONS status alone does not mean the browser permits the POST.
const middleware = source.slice(source.indexOf('app.use((req, res, next) => {\n  const origin = req.headers.origin;'), source.indexOf('// GitHub HMAC'));
assert.equal(status, 204);
for (const header of ["authorization", "content-type", "idempotency-key", "x-admin-unlock", "x-admin-reauth", "x-account-reauth"]) {
  assert.ok(headers.get("access-control-allow-headers").toLowerCase().split(/,\s*/).includes(header), `${header} must be allowed`);
}

console.log("✓ browser origin policy smoke test passed");

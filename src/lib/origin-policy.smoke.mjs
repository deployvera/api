import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isLocalDevelopmentOrigin, shouldRejectBrowserOrigin } from "./origin-policy.js";

for (const origin of ["http://localhost:5173", "http://localhost:5174", "http://127.0.0.1:5196", "https://localhost:3000", "http://[::1]:5173"]) assert.equal(isLocalDevelopmentOrigin(origin), true, origin);
for (const origin of ["null", "file://localhost", "https://localhost.evil.test", "http://evil.localhost:5173", "https://localhost@evil.test", "http://192.168.1.6:5173", "http://localhost:5173/path", "http://localhost:5173?foo=1"]) assert.equal(isLocalDevelopmentOrigin(origin), false, origin);

// Exercise the production allowlist wrapper with private-network mode disabled.
const originFunction = appSource.slice(appSource.indexOf("function isAllowedOrigin("), appSource.indexOf("app.use((req, res, next) => {\n  const origin = req.headers.origin;"));
const allows = new Function("CORS_ORIGINS", "ALLOW_PRIVATE", "PRIVATE_HOST", "isLocalDevelopmentOrigin", `${originFunction}; return isAllowedOrigin;`)(["https://deployvera.com"], false, /never/, isLocalDevelopmentOrigin);
assert.equal(allows("http://localhost:5173"), true);
assert.equal(allows("https://deployvera.com"), true);
assert.equal(allows("https://attacker.apps.deployvera.com"), false);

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
assert.equal(headers.get("access-control-max-age"), "600", "preflight sonucu önbelleğe alınmalı");
for (const header of ["authorization", "content-type", "idempotency-key", "x-admin-unlock", "x-admin-reauth", "x-account-reauth"]) {
  assert.ok(headers.get("access-control-allow-headers").toLowerCase().split(/,\s*/).includes(header), `${header} must be allowed`);
}

console.log("✓ browser origin policy smoke test passed");

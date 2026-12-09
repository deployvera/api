import assert from "node:assert/strict";
import { shouldMailAdmin, ADMIN_MAIL_SUPPRESSED_CODES } from "./admin-mail-policy.js";

for (const code of ["ADMIN_UNLOCK_REQUIRED", "ACCOUNT_REAUTH_REQUIRED", "INVALID_PASSWORD", "INVALID_2FA_CODE",
  "APPROVAL_PENDING", "COMMIT_DEPLOY_UNSUPPORTED", "GITHUB_RATE_LIMITED", "VALIDATION_ERROR"]) {
  for (const status of [400, 401, 403, 404, 409, 422, 429]) {
    assert.equal(shouldMailAdmin(status, code), false, `${status} ${code}`);
  }
}
for (const [status, code] of [[500, "INTERNAL_ERROR"], [502, "DATABASE_BACKEND_UNAVAILABLE"], [503, "DEPLOY_ENGINE_UNAVAILABLE"],
  [503, "AUTH_UNAVAILABLE"], [503, "GITHUB_NOT_CONFIGURED"]]) {
  assert.equal(shouldMailAdmin(status, code), true, `${status} ${code}`);
}
assert.equal(shouldMailAdmin(200, "OK"), false);
assert.equal(shouldMailAdmin(500, ""), false);
assert.equal(shouldMailAdmin(500, undefined), false);
assert.equal(shouldMailAdmin(undefined, "X"), false);
// K3: beklenen istemci hataları ve iş-kuralı kodları hiçbir 4xx durumunda e-posta üretmez
for (const code of ["ATTACHMENT_SCANNER_UNAVAILABLE", "ADMIN_REQUIRED", "INVOICE_NOT_FOUND", "ATTACHMENT_NAME_INVALID",
  "PLAN_NOT_FOUND", "AGREEMENTS_REQUIRED", "IDEMPOTENCY_KEY_INVALID", "WEBHOOK_SIGNATURE_INVALID"]) {
  for (const status of [400, 401, 403, 404, 409, 413, 422, 429]) assert.equal(shouldMailAdmin(status, code), false, `${status} ${code}`);
}
// 5xx dönse bile tarayıcı-yok kodu e-posta üretmez; açık listede durur
assert.ok(ADMIN_MAIL_SUPPRESSED_CODES.includes("ATTACHMENT_SCANNER_UNAVAILABLE"));
assert.equal(shouldMailAdmin(503, "ATTACHMENT_SCANNER_UNAVAILABLE"), false);
// Gerçek yapılandırma/sunucu arızaları (sonek *_INVALID olsa bile) hâlâ bildirilir
assert.equal(shouldMailAdmin(503, "PADDLE_ENV_INVALID"), true);
assert.equal(shouldMailAdmin(500, "INVOICE_LOAD_FAILED"), true);
console.log("admin-mail-policy smoke passed");

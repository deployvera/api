import assert from "node:assert/strict";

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
console.log("admin-mail-policy smoke passed");

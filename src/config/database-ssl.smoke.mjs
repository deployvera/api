import assert from "node:assert/strict";
import { databaseSslOptions } from "./database-ssl.js";

assert.equal(databaseSslOptions({ NODE_ENV: "test" }), false);
assert.deepEqual(databaseSslOptions({ DB_SSL: "require" }), { rejectUnauthorized: false });
assert.deepEqual(databaseSslOptions({ DB_SSL: "verify-full", DB_SSL_CA: "line1\\nline2" }), {
  rejectUnauthorized: true,
  ca: "line1\nline2",
});
assert.throws(() => databaseSslOptions({ NODE_ENV: "production" }), /DB_SSL_CA/);
assert.throws(() => databaseSslOptions({ DB_SSL: "nonsense" }), /DB_SSL disable/);

console.log("✓ database SSL configuration smoke test passed");

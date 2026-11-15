import assert from "node:assert/strict";
import { databasePoolOptions } from "./database-pool.js";

assert.deepEqual(databasePoolOptions({}), {
  max: 10,
  connection: { statement_timeout: 60000, idle_in_transaction_session_timeout: 120000 },
});
const custom = databasePoolOptions({ DB_POOL_MAX: "25", DB_STATEMENT_TIMEOUT_MS: "60000", DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "0" });
assert.equal(custom.max, 25);
assert.equal(custom.connection.statement_timeout, 60000);
assert.equal(custom.connection.idle_in_transaction_session_timeout, 0);
// Geçersiz değerler varsayılana döner.
const bad = databasePoolOptions({ DB_POOL_MAX: "-3", DB_STATEMENT_TIMEOUT_MS: "abc" });
assert.equal(bad.max, 10);
assert.equal(bad.connection.statement_timeout, 60000);
console.log("database-pool smoke: ok");

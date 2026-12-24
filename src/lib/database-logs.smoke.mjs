import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { databaseLogLines, sanitizeDatabaseLogs, readManagedDatabaseLogs } from "./database-logs.js";
assert.equal(databaseLogLines(-1), 200);
assert.equal(databaseLogLines(Infinity), 200);
assert.equal(databaseLogLines(9999), 500);
const postgres = sanitizeDatabaseLogs(`2026-10-03 UTC [1] ERROR: password authentication failed for user "customer@example.com"\nDETAIL: private row content\nSTATEMENT: INSERT INTO users VALUES ('secret')\n  continuation secret\n2026 UTC [2] LOG: database system is ready to accept connections\n2026 UTC [3] FATAL: password=abc mongodb://u:p@host/db`, "POSTGRESQL");
assert.match(postgres, /authentication failed/);
assert.match(postgres, /ready to accept/);
for (const secret of ["customer@example.com", "private row", "INSERT", "continuation", "abc", "u:p"]) assert.ok(!postgres.includes(secret), secret);
const mongo = sanitizeDatabaseLogs(JSON.stringify({ t: { $date: "2026-10-03" }, s: "E", msg: "Authentication failed", attr: { password: "hidden", command: { find: "secret" } } }) + '\ninvalid secret', "MONGODB");
assert.equal(mongo, "2026-10-03 E Authentication failed");
assert.equal(sanitizeDatabaseLogs("LOG: statement: INSERT INTO people VALUES (123)\nLOG: duration: 2ms execute p: SELECT private_field", "POSTGRESQL"), "LOG: [QUERY REDACTED]\nLOG: [QUERY REDACTED]");
let called = false;
await assert.rejects(readManagedDatabaseLogs("owner", "db", 300, { findOwn: async () => ({ user_id: "other", coolify_uuid: "wrong" }), getResourceLogs: async () => { called = true; } }), { code: "DATABASE_NOT_FOUND" });
assert.equal(called, false);
const result = await readManagedDatabaseLogs("owner", "db", 9999, { findOwn: async () => ({ user_id: "owner", coolify_uuid: "owned", engine: "POSTGRESQL" }), getResourceLogs: async (kind, uuid, lines) => { assert.equal(kind,"DATABASE"); assert.equal(uuid,"owned"); assert.equal(lines,500); return { logs: 'LOG: ready', password: 'never expose' }; } });
assert.equal(result.logs,"LOG: ready");
assert.equal(result.password,undefined);
console.log("Database log ownership, limits and sensitive-content tests passed");

// Exercise the actual scope canonicalizer: refreshes reuse one short-lived grant
// and a grant for one database must never cover a second database or a mutation.
const { readFileSync } = await import("node:fs");
const { runInNewContext } = await import("node:vm");
const index = appSource;
const scopeSource = index.slice(index.indexOf("const ACCOUNT_REAUTH_PATH"), index.indexOf("function normalizeRequestedScope"));
const scope = runInNewContext(`${scopeSource}\n({allowed: ACCOUNT_REAUTH_PATH, canonical: canonicalSensitiveReadScope})`);
assert.ok(scope.allowed.test("/managed-databases/one/logs"));
assert.equal(scope.canonical("GET", "/managed-databases/one/logs"), "/managed-databases/one/logs");
assert.notEqual(scope.canonical("GET", "/managed-databases/one/logs"), scope.canonical("GET", "/managed-databases/two/logs"));
assert.equal(scope.canonical("POST", "/managed-databases/one/logs"), null);

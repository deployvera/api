// Motordaki yönetilen veritabanı, veritabanısız denetimler: bayrak, motor çağrıları, yedek biçimi, hata yanıtı, uç korumaları.
// Uçtan uca akış ve sahiplik: engine-databases.integration.mjs.
import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createEngineClient, EngineRuntimeError } from "./engine-runtime.js";
import { managedAdminAccessProblem, managedDatabaseEndpoint, managedDatabaseUri } from "./managed-database.js";
import { backupSupported } from "./database-backup-policy.js";
import { restoreRequestTicket } from "./database-backups.js";
import { __setEngineClient } from "./runtime.js";
import { controlEngineDatabase, engineBackupDeps, newDatabasesOnEngine, unlinkEngineDatabase } from "./engine-databases.js";

const on = { ENGINE_RUNTIME_ENABLED: "true", ENGINE_RUNTIME_URL: "http://engine.test", ENGINE_RUNTIME_TOKEN: "gizli-belirtec" };
// Yeni veritabanı varsayılan olarak Coolify'da; motor açık olması tek başına yetmez, motor kapalıyken bayrak da yetmez.
assert.equal(newDatabasesOnEngine({}), false);
assert.equal(newDatabasesOnEngine(on), false);
assert.equal(newDatabasesOnEngine({ ENGINE_NEW_DATABASES: "true" }), false);
assert.equal(newDatabasesOnEngine({ ...on, ENGINE_NEW_DATABASES: "true" }), true);

const row = { id: "x", runtime: "ENGINE", engine: "VALKEY", engine_workload_id: "dv-0123456789ab", service_status: "ACTIVE", status: "RUNNING", name: "Önbellek" };
assert.equal(managedDatabaseEndpoint(row).address, "dv-0123456789ab:6379");
assert.deepEqual(managedDatabaseUri({ row, password: "p" }), { uri: "redis://default:p@dv-0123456789ab:6379/0", variable: "REDIS_URL" });
assert.equal(managedAdminAccessProblem(row, ["REDIS"]).code, "DATABASE_RUNTIME_UNSUPPORTED");
assert.deepEqual([backupSupported(row), backupSupported({ engine: "REDIS", runtime: "COOLIFY" }), backupSupported({ engine: "MYSQL" })], [true, false, true]);
assert.match(restoreRequestTicket(row, "engine-10").message, /yeni bir veritabanı açar/);
assert.match(restoreRequestTicket({ ...row, runtime: "COOLIFY" }, "abcdefgh").message, /üzerine yazar/);

// Motor çağrıları.
const calls = []; let reply = () => [200, {}];
const fetchImpl = async (url, { method, body }) => {
  calls.push([method, String(url).replace("http://engine.test/v1/workloads/", ""), body && JSON.parse(body)]);
  const [status, value] = reply(method, url);
  return new Response(JSON.stringify(value), { status });
};
__setEngineClient(createEngineClient({ env: on, fetchImpl }));
const take = () => calls.splice(0);
reply = () => [200, { current_release: null }];
await controlEngineDatabase(row, "start");
assert.deepEqual(take().map(([m, p]) => `${m} ${p}`), ["GET dv-0123456789ab", "POST dv-0123456789ab/deploy"], "hiç yayınlanmamışsa başlat ilk dağıtımdır");

const deps = engineBackupDeps();
reply = () => [200, { schedule: { cron: "5 3 * * *", keep: 3, enabled: false }, backups: [], restores: [] }];
await deps.updateBackup(row.engine_workload_id, "engine-schedule", { enabled: true });
assert.deepEqual(take().at(-1), ["PUT", "dv-0123456789ab/backups/schedule", { cron: "5 3 * * *", keep: 3, enabled: true }], "gönderilmeyen alan korunur");
await deps.updateBackup(row.engine_workload_id, "engine-schedule", { backup_now: true });
assert.deepEqual(take().map(([m, p]) => `${m} ${p}`), ["GET dv-0123456789ab/backups", "POST dv-0123456789ab/backups"], "yalnız elle yedek: zamanlama yazılmaz");
for (const status of [403, 404, 405]) { reply = () => [status, {}]; await assert.rejects(deps.listBackups("dv-0123456789ab"), { code: "ENGINE_BACKUPS_UNAVAILABLE" }); }
reply = () => [500, { error: "gizli-belirtec" }];
await assert.rejects(deps.listBackups("dv-0123456789ab"), (error) => error.code === "ENGINE_HTTP_500" && !JSON.stringify([error, error.message, error.stack]).includes("gizli"));
// Bağ koparma spec'in kalanını korur.
take(); reply = () => [200, { spec: { strategy: "railpack", databases: [{ id: "dv-0123456789ab", env: "A" }, { id: "dv-ffffffffffff", env: "B" }] } }];
await unlinkEngineDatabase({ engine_workload_id: "dv-aaaaaaaaaaaa" }, row);
assert.deepEqual(take().at(-1), ["PATCH", "dv-aaaaaaaaaaaa", { spec: { strategy: "railpack", databases: [{ id: "dv-ffffffffffff", env: "B" }] } }]);
__setEngineClient(null);

// Hata yanıtı: durum kodu + kod; motor iletisi gitmez.
const index = appSource;
class ManagedDatabaseError extends Error { constructor(code) { super("ileti"); this.code = code; } }
const respond = runInNewContext(`(${index.match(/function managedDatabaseErrorResponse\([\s\S]*?\n\}/)[0]})`, { ManagedDatabaseError, console: { error() {} } });
const answer = (error) => { const out = []; respond({ status(code) { out.push(code); return this; }, json(body) { out.push(body.code); } }, error); return out; };
for (const [status, code] of [
  [403, "DATABASE_LINK_OWNER_MISMATCH"], [404, "DEPLOYMENT_NOT_FOUND"], [404, "DATABASE_LINK_NOT_FOUND"], [409, "DATABASE_LINKED"], [409, "DATABASE_RUNTIME_UNSUPPORTED"],
  [409, "DATABASE_LINK_SERVICE_MISMATCH"], [409, "DATABASE_PASSWORD_UNAVAILABLE"], [503, "ENGINE_BACKUPS_UNAVAILABLE"], [400, "DATABASE_LINK_ENV_INVALID"],
]) assert.deepEqual(answer(new ManagedDatabaseError(code)), [status, code]);
for (const [status, code, http] of [[504, "ENGINE_TIMEOUT"], [503, "ENGINE_RUNTIME_DISABLED"], [502, "ENGINE_UNREACHABLE"], [409, "ENGINE_HTTP_409", 409], [502, "ENGINE_HTTP_500", 500]]) {
  assert.deepEqual(answer(new EngineRuntimeError(code, http)), [status, code]);
}

// Bağ uçları komşu yazma uçlarıyla aynı korumada.
const guards = "requireAuth, requirePrivilegedAccountUnlock, managedDatabaseMutationLimiter";
assert.match(index, new RegExp(`router\\.post\\("/managed-databases/:id/links", ${guards}`));
assert.match(index, new RegExp(`router\\.delete\\("/managed-databases/:id/links/:deploymentId", ${guards}`));
console.log("PASS: engine databases default off, never reach Coolify, map backups, keep spec on link changes, coded errors without secrets");

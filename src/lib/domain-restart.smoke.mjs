import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { domainRestartAction, shouldRunPendingDomainRestart } from "./domain-restart.js";

assert.equal(domainRestartAction("LIVE"), "restart");
for (const status of ["QUEUED", "BUILDING", "STARTING"]) assert.equal(domainRestartAction(status), "defer", status);
for (const status of ["STOPPED", "FAILED", "SUSPENDED", undefined]) assert.equal(domainRestartAction(status), "none", String(status));

const run = (over) => shouldRunPendingDomainRestart({
  before: { status: "BUILDING", domain_restart_pending: true }, status: "LIVE", published: true, ...over,
});
assert.equal(run({}), true, "derleme bitip yayına çıkınca çalışır");
assert.equal(run({ before: { status: "BUILDING", domain_restart_pending: false } }), false, "bayrak yoksa çalışmaz");
assert.equal(run({ before: { status: "LIVE", domain_restart_pending: true } }), false, "zaten LIVE iken geçiş sayılmaz");
assert.equal(run({ published: false }), false, "yayınlanmamış LIVE işareti sayılmaz");
assert.equal(run({ status: "FAILED" }), false, "başarısız derlemede çalışmaz");
assert.equal(run({ before: undefined }), false);

const sql = (await readFile(new URL("../../db/222_domain_restart_pending.sql", import.meta.url), "utf8"))
  .split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
assert.match(sql, /ADD COLUMN IF NOT EXISTS domain_restart_pending boolean NOT NULL DEFAULT false/);
assert.ok(!/\b(DROP|TRUNCATE|DELETE|UPDATE)\b/i.test(sql), "yıkıcı ifade yok");

const src = await readFile(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(src, /from "\.\/domain-restart\.js"/, "deployments.js yardımcıyı kullanır");
assert.equal((src.match(/domainRestartAction\(/g) || []).length, 3, "bağlama, kaldırma ve erteleme aynı kararı kullanır");
assert.match(src, /shouldRunPendingDomainRestart\(/, "setStatus bekleyen yeniden başlatmayı çalıştırır");
console.log("✓ alan adı yeniden başlatma: LIVE hemen, derleme sürerken canlıya çıkınca bir kez");

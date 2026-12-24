import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import {
  readDatabaseBackups, enableDatabaseBackup, requestDatabaseRestore, publicExecution, ensureDatabaseBackup,
  restoreFromScheduledBackup, readRestoreStatus, runDatabaseBackupNow,
} from "./database-backups.js";
import { backupConfig, dailyCron, schedulePatch, classifyExecutions, backupPathFor, isDumpAll, publicPolicy } from "./database-backup-policy.js";

const OFFSITE = backupConfig({ BACKUP_S3_STORAGE_UUID: "s3-storage-uuid-1" });
const LOCAL_ONLY = backupConfig({});
assert.deepEqual([OFFSITE.localKeep, OFFSITE.offsiteDays, LOCAL_ONLY.s3StorageUuid], [7, 30, null]);
assert.equal(backupConfig({ BACKUP_S3_STORAGE_UUID: "bad value!" }).s3StorageUuid, null, "geçersiz uuid yok sayılır");
assert.deepEqual(publicPolicy(OFFSITE), { frequency: "daily", onServerCount: 7, offsite: { enabled: true, retentionDays: 30 }, retentionDays: 30 });
assert.equal(publicPolicy(LOCAL_ONLY).retentionDays, 7, "dış depo yoksa panel 30 gün vaat etmez");

const row = { id: "d1", user_id: "u1", coolify_uuid: "c1", engine: "POSTGRESQL", name: "main", database_name: "main_db", service_id: null, status: "RUNNING", created_at: "2026-11-01T00:00:00Z", backup_offsite_since: null };
const other = { id: "d2", user_id: "u2", coolify_uuid: "c2", engine: "POSTGRESQL", name: "theirs", database_name: "theirs", status: "RUNNING" };
const findOwn = async (u, id) => (id === "d1" ? row : id === "d2" ? other : null);
// RLS gibi: yalnız sahibi satırı görür.
const findOwnRls = async (u, id) => { const r = await findOwn(u, id); return r && r.user_id === u ? r : null; };
const dir = (uuid) => `/data/coolify/backups/databases/team-1/pg-${uuid}`;
const exec = (uuid, day, extra = {}) => ({ uuid, status: "success", size: 1000, created_at: `2026-12-${String(day).padStart(2, "0")}T03:00:00Z`, filename: `${dir("c1")}/pg-dump-main_db-${day}-${uuid}.dmp`, message: null, ...extra });

// ── Okuma: temizlenmiş çıktı, dürüst durum ──
const schedule = { uuid: "s1", enabled: true, frequency: "5 3 * * *", database_backup_retention_amount_locally: 7, s3_storage_uuid: "secret-s3", filename: "x" };
const executions = Array.from({ length: 10 }, (_, i) => exec(`exec-${String(10 - i).padStart(8, "0")}`, 10 - i));
const read = await readDatabaseBackups("u1", "d1", {
  findOwn, config: OFFSITE, now: () => Date.parse("2026-12-10T12:00:00Z"),
  listBackups: async () => [schedule],
  listExecutions: async () => ({ executions }),
});
assert.equal(read.supported, true);
assert.equal(read.state, "ok");
assert.equal(read.lastSuccessAt, "2026-12-10T03:00:00Z");
assert.equal(read.backups.length, 10);
assert.equal(read.backups.filter((b) => b.onServer).length, 7, "yalnız en yeni 7 yedek sunucuda");
assert.equal(read.backups.at(-1).onServer, false);
assert.equal(read.backups.at(-1).restorable, false, "ne sunucuda ne dış depoda: geri yüklenemez ve öyle gösterilir");
assert.ok(read.backups.every((b) => b.offsite === false), "offsite_since yoksa hiçbir yürütme dış kopyalı sayılmaz");
assert.ok(!JSON.stringify(read).includes("secret-s3") && !JSON.stringify(read).includes("/data/coolify"), "yol ve S3 bilgisi sızmaz");
assert.deepEqual(read.schedules[0], { id: "s1", enabled: true, frequency: "5 3 * * *", retentionCount: 7 });
assert.deepEqual(Object.keys(read.executions[0]).sort(), ["createdAt", "id", "sizeBytes", "status"], "eski panel alanları korunur");

// Dış kopya yalnız zamanlamaya eklendikten sonraki yürütmelerde
const since = { ...row, backup_offsite_since: "2026-12-09T00:00:00Z" };
const withOffsite = await readDatabaseBackups("u1", "d1", { findOwn: async () => since, config: OFFSITE, now: () => Date.parse("2026-12-10T12:00:00Z"), listBackups: async () => [schedule], listExecutions: async () => ({ executions }) });
assert.deepEqual(withOffsite.backups.filter((b) => b.offsite).map((b) => b.id), ["exec-00000010", "exec-00000009"]);

// Başarısız yedek ve gecikme dürüstçe görünür
const failing = await readDatabaseBackups("u1", "d1", { findOwn, config: OFFSITE, now: () => Date.parse("2026-12-10T12:00:00Z"), listBackups: async () => [schedule], listExecutions: async () => ({ executions: [exec("exec-fail0001", 10, { status: "failed" }), ...executions.slice(1)] }) });
assert.equal(failing.state, "failing"); assert.equal(failing.lastFailureAt, "2026-12-10T03:00:00Z"); assert.equal(failing.lastSuccessAt, "2026-12-09T03:00:00Z");
const stale = await readDatabaseBackups("u1", "d1", { findOwn, config: OFFSITE, now: () => Date.parse("2026-12-20T12:00:00Z"), listBackups: async () => [schedule], listExecutions: async () => ({ executions }) });
assert.equal(stale.state, "stale");
const empty = await readDatabaseBackups("u1", "d1", { findOwn, config: OFFSITE, now: () => Date.parse("2026-11-01T01:00:00Z"), listBackups: async () => [schedule], listExecutions: async () => ({ executions: [] }) });
assert.equal(empty.state, "pending"); assert.equal(empty.lastSuccessAt, null);
const none = await readDatabaseBackups("u1", "d1", { findOwn, config: OFFSITE, listBackups: async () => [], listExecutions: async () => [] });
assert.equal(none.state, "not_configured");
const warned = classifyExecutions([exec("e-warn0001", 5, { message: "Warning: Storage upload failed: x" })], { config: OFFSITE, offsiteSince: "2026-12-01T00:00:00Z" });
assert.equal(warned[0].offsiteFailed, true); assert.equal(warned[0].offsite, false); assert.equal(warned[0].restorable, true, "yerelde hâlâ var");

// Redis: açıkça desteklenmiyor (hata değil)
const redis = await readDatabaseBackups("u1", "d1", { findOwn: async () => ({ ...row, engine: "REDIS" }), listBackups: async () => { throw new Error("çağrılmamalı"); }, listExecutions: async () => [] });
assert.equal(redis.supported, false); assert.equal(redis.reason, "redis_not_backed_up");

// Sahiplik
await assert.rejects(readDatabaseBackups("u2", "d1", { findOwn, listBackups: async () => [], listExecutions: async () => [] }), { code: "DATABASE_NOT_FOUND" });
await assert.rejects(readDatabaseBackups("u1", "d9", { findOwn, listBackups: async () => [], listExecutions: async () => [] }), { code: "DATABASE_NOT_FOUND" });
await assert.rejects(readDatabaseBackups("u1", "d1", { findOwn: async () => ({ ...row, engine: "MARIA" }), listBackups: async () => [], listExecutions: async () => [] }), { code: "BACKUP_ENGINE_UNSUPPORTED" });

// ── Varsayılan açık: zamanlama yoksa oluşturulur; politika bozulmuşsa düzeltilir; idempotent ──
let created;
const makeDeps = (schedules, config = OFFSITE) => ({ findOwn, config, listBackups: async () => schedules, createBackup: async (u, body) => { created = { u, body }; return { uuid: "n1" }; }, updateBackup: async (u, s, body) => { created = { u, s, body }; return {}; } });
const first = await ensureDatabaseBackup(row, makeDeps([]));
assert.equal(first.action, "created"); assert.equal(first.offsiteActive, true);
assert.equal(created.body.enabled, true);
assert.match(created.body.frequency, /^\d{1,2} 3 \* \* \*$/);
assert.equal(created.body.frequency, dailyCron("c1"));
assert.equal(created.body.database_backup_retention_amount_locally, 7);
assert.equal(created.body.database_backup_retention_days_locally, 0, "gün kuralı kapalı: yerelde tam 7 yedek");
assert.equal(created.body.save_s3, true); assert.equal(created.body.s3_storage_uuid, "s3-storage-uuid-1");
assert.equal(created.body.database_backup_retention_days_s3, 30); assert.equal(created.body.database_backup_retention_amount_s3, 0);
assert.equal(created.body.dump_all, false);
assert.ok(!("backup_now" in created.body));
await ensureDatabaseBackup(row, makeDeps([]), { backupNow: true });
assert.equal(created.body.backup_now, true);
created = null;
const dry = await ensureDatabaseBackup(row, makeDeps([]), { dryRun: true });
assert.equal(dry.action, "created"); assert.equal(created, null, "kuru çalışma yazmaz");

// Yerel dış depo yoksa S3 alanı gönderilmez; yerel saklama yine uygulanır
await ensureDatabaseBackup(row, makeDeps([], LOCAL_ONLY));
assert.ok(!("save_s3" in created.body) && !("s3_storage_uuid" in created.body));
assert.equal(created.body.database_backup_retention_amount_locally, 7);

// Eski opt-in zamanlama (haftalık, kapalı, 14 gün yerel, S3 yok): politikaya getirilir; dump modu korunur
const legacy = { uuid: "s1", enabled: false, frequency: "0 3 * * 0", save_s3: false, dump_all: true, database_backup_retention_amount_locally: 7, database_backup_retention_days_locally: 14 };
const patched = await ensureDatabaseBackup(row, makeDeps([legacy]));
assert.equal(patched.action, "updated");
assert.equal(created.s, "s1");
assert.equal(created.body.enabled, true); assert.equal(created.body.frequency, dailyCron("c1")); assert.equal(created.body.database_backup_retention_days_locally, 0);
assert.equal(created.body.save_s3, true); assert.deepEqual(created.body.s3_storage_uuids, ["s3-storage-uuid-1"]);
assert.ok(!("dump_all" in created.body) && !("databases_to_backup" in created.body), "dump modu değişmez (eski yürütmeler geri yüklenebilsin)");
// Politikaya uygun zamanlama: değişiklik yok (idempotent)
const good = { uuid: "s1", enabled: true, frequency: "17 3 * * *", save_s3: true, s3_storage_uuid: "s3-storage-uuid-1", s3_storage_uuids: ["s3-storage-uuid-1"], disable_local_backup: false,
  database_backup_retention_amount_locally: 7, database_backup_retention_days_locally: 0, database_backup_retention_max_storage_locally: null,
  database_backup_retention_amount_s3: 0, database_backup_retention_days_s3: 30, database_backup_retention_max_storage_s3: 0 };
assert.deepEqual(schedulePatch(good, OFFSITE, "c1"), {});
created = null;
assert.equal((await ensureDatabaseBackup(row, makeDeps([good]))).action, "ok"); assert.equal(created, null);
await assert.rejects(ensureDatabaseBackup({ ...row, coolify_uuid: null }, makeDeps([])), { code: "DATABASE_CONNECTION_PENDING" });
assert.equal((await ensureDatabaseBackup({ ...row, engine: "REDIS" }, makeDeps([]))).action, "unsupported");
// ── Elle "şimdi yedekle" ──
const idle = { listExecutions: async () => ({ executions: [exec("exec-idle0001", 5)] }) };
created = null;
assert.deepEqual(await runDatabaseBackupNow("u1", "d1", { ...makeDeps([good]), ...idle }), { started: true, scheduleId: "s1" });
assert.deepEqual(created, { u: "c1", s: "s1", body: { backup_now: true } }, "tek PATCH, yalnız backup_now");
created = null;
assert.deepEqual(await runDatabaseBackupNow("u1", "d1", { ...makeDeps([]), ...idle }), { started: true, scheduleId: "n1" });
assert.equal(created.body.backup_now, true); assert.equal(created.body.enabled, true, "zamanlama yoksa oluşturulup hemen çalışır");
created = null;
await assert.rejects(runDatabaseBackupNow("u1", "d1", { ...makeDeps([good]), ...idle, findOwn: async () => ({ ...row, status: "STOPPED" }) }), { code: "DATABASE_NOT_RUNNING" });
await assert.rejects(runDatabaseBackupNow("u1", "d1", { ...makeDeps([good]), listExecutions: async () => ({ executions: [exec("exec-run00001", 6, { status: "running" }), exec("exec-old00001", 5)] }) }), { code: "BACKUP_ALREADY_RUNNING" });
await assert.rejects(runDatabaseBackupNow("u2", "d1", { ...makeDeps([good]), ...idle }), { code: "DATABASE_NOT_FOUND" });
await assert.rejects(runDatabaseBackupNow("u1", "d1", { ...makeDeps([good]), ...idle, findOwn: async () => ({ ...row, engine: "REDIS" }) }), { code: "BACKUP_ENGINE_UNSUPPORTED" });
assert.equal(created, null, "reddedilen çağrılar hiçbir şey yazmaz");
// Eski "yedeği aç" ucu artık yalnız politikayı uygular
assert.equal((await enableDatabaseBackup("u1", "d1", {}, { ...makeDeps([]) })).action, "created");
await assert.rejects(enableDatabaseBackup("u2", "d1", {}, makeDeps([])), { code: "DATABASE_NOT_FOUND" });

// ── Zamanlanmış yedekten geri yükleme: yetki ve güvenlik ──
const restoreRecords = new Map();
const stateOf = (extra = {}) => {
  const log = { imports: [], patches: [], listCalls: 0 };
  const known = executions.map((e) => ({ ...e }));
  const deps = {
    findOwn: findOwnRls, config: { ...OFFSITE }, now: () => Date.parse("2026-12-10T12:00:00Z"), sleep: async () => {}, snapshotPollMs: 0,
    listBackups: async (uuid) => (uuid === "c1" ? [{ ...good, uuid: "s1" }] : [{ ...good, uuid: "s2" }]),
    listExecutions: async (uuid) => {
      log.listCalls += 1;
      if (uuid !== "c1") return { executions: [exec("other-exec-0001", 9, { filename: `${dir("c2")}/pg-dump-x-1-other-exec-0001.dmp` })] };
      return { executions: [...(log.snapshot ? [log.snapshot] : []), ...known] };
    },
    updateBackup: async (uuid, s, body) => { log.patches.push({ uuid, s, body }); if (body.backup_now) log.snapshot = exec("snapshot-0001", 11, { size: 5 }); return {}; },
    startImport: async (uuid, body) => { log.imports.push({ uuid, body }); return { id: 42 }; },
    getImport: async () => ({ status: "finished", exit_code: 0, finished_at: "x", output: "SECRET OUTPUT" }),
    lock: { acquire: async () => "tok", release: async () => {} },
    recordRestore: async (id, value) => { restoreRecords.set(id, value); },
    lookupRestore: async (id) => restoreRecords.get(id) ?? null,
    ...extra,
  };
  return { deps, log };
};

// Başarılı geri yükleme: önce güvenlik anlık görüntüsü, sonra yerel kaynaktan içe aktarma, replace_existing
{
  const { deps, log } = stateOf();
  const result = await restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main" }, deps);
  assert.deepEqual([result.restoreId, result.source, result.snapshotId, result.backupId], ["42", "server", "snapshot-0001", "exec-00000008"]);
  assert.deepEqual(log.patches.map((p) => p.body), [{ backup_now: true }], "snapshot aynı zamanlamayla alınır");
  assert.equal(log.imports.length, 1);
  assert.equal(log.imports[0].uuid, "c1");
  assert.deepEqual(log.imports[0].body, { source: "server", path: `${dir("c1")}/pg-dump-main_db-8-exec-00000008.dmp`, dump_all: false, replace_existing: true, keep_owners: false });
}
// 8 günden eski ve yalnız dış depoda: S3 kaynağından, anahtar baştaki / olmadan
{
  const { deps, log } = stateOf({ findOwn: async () => ({ ...row, backup_offsite_since: "2026-11-01T00:00:00Z" }) });
  const r = await restoreFromScheduledBackup("u1", "d1", "exec-00000001", { confirmation: "main_db", skipSnapshot: true }, deps);
  assert.equal(r.source, "s3"); assert.equal(r.snapshotId, null);
  assert.equal(log.patches.length, 0, "skipSnapshot açıkça verilmedikçe atlanmaz");
  assert.equal(log.imports[0].body.source, "s3"); assert.equal(log.imports[0].body.s3_storage_uuid, "s3-storage-uuid-1");
  assert.ok(!log.imports[0].body.path.startsWith("/"));
}
// pg_dumpall (dump_all) yedeği dump_all ile geri yüklenir; yerel hata olursa dış depoya düşülür
{
  const dumpAll = exec("exec-dumpall01", 12, { filename: `${dir("c1")}/pg-dump-all-1-exec-dumpall01.gz` });
  assert.equal(isDumpAll(dumpAll.filename), true); assert.equal(isDumpAll(exec("x", 1).filename), false);
  const { deps, log } = stateOf({ findOwn: async () => ({ ...row, backup_offsite_since: "2026-11-01T00:00:00Z" }), listExecutions: async () => ({ executions: [dumpAll] }) });
  let n = 0;
  deps.startImport = async (uuid, body) => { log.imports.push({ body }); if (n++ === 0) throw Object.assign(new Error("not found"), { status: 422 }); return { id: 7 }; };
  const r = await restoreFromScheduledBackup("u1", "d1", "exec-dumpall01", { confirmation: "main", skipSnapshot: true }, deps);
  assert.equal(r.source, "s3"); assert.equal(log.imports[0].body.dump_all, true); assert.equal(log.imports.length, 2);
}

// Yetki: başka kullanıcı, başka veritabanının yedeği, uydurma kimlik, yol enjeksiyonu
{
  const { deps, log } = stateOf();
  await assert.rejects(restoreFromScheduledBackup("u2", "d1", "exec-00000008", { confirmation: "main" }, deps), { code: "DATABASE_NOT_FOUND" }, "başkasının veritabanı");
  await assert.rejects(restoreFromScheduledBackup("u1", "d2", "exec-00000008", { confirmation: "theirs" }, deps), { code: "DATABASE_NOT_FOUND" }, "RLS: u1, u2'nin veritabanını göremez");
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "other-exec-0001", { confirmation: "main" }, deps), { code: "BACKUP_NOT_FOUND" }, "başka veritabanının yedek kimliği bu veritabanına uygulanamaz");
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "../../etc/passwd", { confirmation: "main" }, deps), { code: "BACKUP_ID_INVALID" });
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "yanlis" }, deps), { code: "RESTORE_CONFIRMATION_REQUIRED" });
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", {}, deps), { code: "RESTORE_CONFIRMATION_REQUIRED" });
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000001", { confirmation: "main" }, deps), { code: "BACKUP_NOT_RESTORABLE" }, "ne sunucuda ne dış depoda");
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main" }, { ...deps, findOwn: async () => ({ ...row, status: "STOPPED" }) }), { code: "DATABASE_NOT_RUNNING" });
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main" }, { ...deps, findOwn: async () => ({ ...row, engine: "REDIS" }) }), { code: "BACKUP_ENGINE_UNSUPPORTED" });
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main" }, { ...deps, lock: { acquire: async () => null } }), { code: "RESTORE_IN_PROGRESS" });
  assert.equal(log.imports.length, 0, "reddedilen hiçbir istek içe aktarma başlatmaz");
}
// Dosya yolu başka veritabanının dizinindeyse (bozuk/enjekte kayıt) reddedilir
{
  const foreign = exec("exec-foreign01", 9, { filename: `${dir("c2")}/pg-dump-x-9-exec-foreign01.dmp` });
  const { deps, log } = stateOf({ listExecutions: async () => ({ executions: [foreign] }) });
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-foreign01", { confirmation: "main", skipSnapshot: true }, deps), { code: "BACKUP_NOT_RESTORABLE" });
  assert.equal(log.imports.length, 0);
  for (const bad of [`${dir("c1")}/../c2-x/pg-dump-a-1-u.dmp`, "relative/pg-dump-a.dmp", `${dir("c1")}/evil.sh`, `${dir("c1")}/pg-dump-a b.dmp`, null]) assert.equal(backupPathFor(bad, "c1"), null, String(bad));
}
// Anlık görüntü başarısız / zaman aşımı / eski yedeği silecek: geri yükleme başlamaz
{
  const { deps, log } = stateOf();
  deps.updateBackup = async () => { log.snapshot = exec("snapshot-bad01", 11, { status: "failed" }); return {}; };
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main" }, deps), { code: "PRE_RESTORE_SNAPSHOT_FAILED" });
  assert.equal(log.imports.length, 0);
  const slow = stateOf({ snapshotTimeoutMs: 5 }); slow.deps.updateBackup = async () => ({}); let t = 0; slow.deps.now = () => (t += 10);
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main" }, slow.deps), { code: "PRE_RESTORE_SNAPSHOT_TIMEOUT" });
  const edge = stateOf(); // yalnız sunucuda ve en eski yerel yedek: yeni anlık görüntü onu silerdi
  edge.deps.findOwn = async () => row;
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000004", { confirmation: "main" }, edge.deps), { code: "PRE_RESTORE_SNAPSHOT_WOULD_EVICT" });
  assert.equal(edge.log.patches.length, 0);
}
// Coolify 409 (devam eden içe aktarma) açık hataya çevrilir
{
  const { deps } = stateOf();
  deps.startImport = async () => { throw Object.assign(new Error("running"), { status: 409 }); };
  await assert.rejects(restoreFromScheduledBackup("u1", "d1", "exec-00000008", { confirmation: "main", skipSnapshot: true }, deps), { code: "RESTORE_IN_PROGRESS" });
}
// Geri yükleme durumu: ham çıktı yok, yalnız sahibine
{
  const { deps } = stateOf();
  restoreRecords.set("42", { userId: "u1", databaseId: "d1" });
  // Bilinmeyen ya da başka kullanıcının/veritabanının kaydı: 404 (RESTORE_NOT_FOUND), Coolify'a hiç sorulmaz.
  let asked = false;
  const spy = { ...deps, getImport: async () => { asked = true; return { status: "finished" }; } };
  await assert.rejects(readRestoreStatus("u1", "d1", "999", spy), { code: "RESTORE_NOT_FOUND" });
  restoreRecords.set("77", { userId: "u2", databaseId: "d1" });
  await assert.rejects(readRestoreStatus("u1", "d1", "77", spy), { code: "RESTORE_NOT_FOUND" });
  restoreRecords.set("78", { userId: "u1", databaseId: "d-other" });
  await assert.rejects(readRestoreStatus("u1", "d1", "78", spy), { code: "RESTORE_NOT_FOUND" });
  assert.equal(asked, false);
  const s = await readRestoreStatus("u1", "d1", "42", deps);
  assert.deepEqual(s, { restoreId: "42", state: "success", finishedAt: "x" });
  assert.ok(!JSON.stringify(s).includes("SECRET"));
  assert.equal((await readRestoreStatus("u1", "d1", "42", { ...deps, getImport: async () => ({ status: "finished", exit_code: 1 }) })).state, "failed");
  assert.equal((await readRestoreStatus("u1", "d1", "42", { ...deps, getImport: async () => ({ status: "in_progress" }) })).state, "running");
  await assert.rejects(readRestoreStatus("u2", "d1", "42", deps), { code: "DATABASE_NOT_FOUND" });
  await assert.rejects(readRestoreStatus("u1", "d1", "4x", deps), { code: "RESTORE_ID_INVALID" });
}

// Eski destek yolu hâlâ çalışır
let ticket;
await requestDatabaseRestore("u1", "d1", { backupId: "e1e1e1e1e1", note: "yanlış silme" }, { findOwn, createTicket: async (_u, t) => { ticket = t; return { id: "t1" }; } });
assert.equal(ticket.department, "TECHNICAL"); assert.match(ticket.message, /e1e1e1e1e1/);
await assert.rejects(requestDatabaseRestore("u1", "d1", { backupId: "../x" }, { findOwn, createTicket: async () => ({}) }), { code: "BACKUP_ID_INVALID" });
assert.equal(publicExecution({ uuid: "x", size: "abc" }).sizeBytes, null);
// /account/reauth kapsamı: panelin (user-panel app/api/client.ts) tam yolunu kabul eder, bozuk olanı reddeder.
{
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const source = appSource;
  const pattern = runInNewContext(`${source.match(/const ACCOUNT_REAUTH_PATH = .*;/)[0]}\nACCOUNT_REAUTH_PATH`);
  assert.ok(pattern.test("/managed-databases/9f1c2d3e-aaaa-bbbb-cccc-0123456789ab/backups/exec-00000008/restore"), "panel path is accepted");
  for (const bad of [
    "/managed-databases/x/backups/exec-00000008/restore/extra", "/managed-databases/x/backups//restore", "/managed-databases/x/backups/short/restore",
    "/managed-databases/x/backups/../restore", "/managed-databases/x/backups/exec-00000008/restore?x=1", "/managed-databases/x/backups/exec 00000008/restore",
    "/managed-databases/x/backups/exec-00000008", `/managed-databases/x/backups/${"a".repeat(65)}/restore`,
  ]) assert.ok(!pattern.test(bad), `malformed path rejected: ${bad}`);
  // Durum yoklaması yeniden kimlik doğrulama istemez (yalnız kayıtlı sahibine okunur).
  assert.ok(!pattern.test("/managed-databases/x/restores/42"));
  assert.doesNotMatch(source.match(/router\.get\("\/managed-databases\/:id\/restores\/:restoreId"[^\n]*\n[^\n]*/)[0], /requireAccountReauth/);
}

console.log("✓ database backups: default-on policy, retention fields, honest states, restore-from-any-scheduled-backup authz and safety");

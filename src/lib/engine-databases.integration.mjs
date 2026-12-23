import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Gerçek PostgreSQL + Redis, sahte motor: ENGINE veritabanının bütün işlemleri motora gider, Coolify'a hiç istek atılmaz;
// COOLIFY satırı eskisi gibi Coolify'dan yürür. Sahiplik, motor hatası ve sır sızıntısı burada denetlenir.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
Object.assign(process.env, {
  ENGINE_RUNTIME_ENABLED: "true", ENGINE_RUNTIME_URL: "http://engine.test", ENGINE_RUNTIME_TOKEN: "motor-belirteci",
  COOLIFY_URL: "http://coolify.test", COOLIFY_TOKEN: "tok", COOLIFY_SERVER_UUID: "server",
});
delete process.env.ENGINE_NEW_DATABASES;

// ---------------------------------------------------------- sahte motor ---
const workloads = new Map(); // id -> { replicas, spec, current_release, password }
const schedules = new Map();
let backups = []; let restores = [];
let backupsLive = true; let failNext = null; let coolifyCalls = 0; let coolifyAllowed = false; let coolifyEnvs = [];
const calls = [];
const T = "2026-12-01T10:00:00Z";
function engineReply(method, path, body) {
  if (failNext && failNext.match(method, path)) { const { status, unreachable } = failNext; failNext = null; if (unreachable) throw new TypeError("http://engine.test motor-belirteci"); return [status, { error: "http://engine.test motor-belirteci" }]; }
  if (method === "POST" && path === "/v1/workloads") {
    if (workloads.has(body.id)) return [409, {}];
    workloads.set(body.id, { id: body.id, replicas: body.replicas, spec: body.spec, current_release: null, password: body.password });
    return [201, {}];
  }
  const [, id, tail = ""] = /^\/v1\/workloads\/([^/]+)(\/.*)?$/.exec(path);
  const found = workloads.get(id);
  if (tail.startsWith("/backups") && !backupsLive) return [404, {}];
  if (!found) return [404, {}];
  const { password: _password, ...view } = found;
  if (method === "GET" && !tail) return [200, view];
  if (method === "PATCH") { found.spec = body.spec; return [200, view]; }
  if (method === "DELETE") {
    if ([...workloads.values()].some((w) => w.spec.databases?.some((link) => link.id === id))) return [409, {}];
    workloads.delete(id); return [204, null];
  }
  if (tail === "/deploy") { Object.assign(found, { replicas: 1, current_release: 1 }); return [202, { id: 1 }]; }
  if (tail === "/stop") { found.replicas = 0; return [200, {}]; }
  if (tail === "/start") { found.replicas = 1; return [200, {}]; }
  if (tail === "/restart") return [202, { id: 2 }];
  if (tail === "/releases") return [200, found.current_release ? [{ id: 1, status: "live" }] : []];
  if (tail === "/logs") return [200, "2026-12-01 LOG:  database system is ready\n2026-12-01 STATEMENT:  select gizli-veri"];
  if (tail === "/backups/schedule") { schedules.set(id, body); return [200, body]; }
  if (tail === "/backups" && method === "GET") {
    return [200, { schedule: schedules.get(id) ?? null, backups: backups.filter((b) => b.workload === id), restores: restores.filter((r) => r.source === id || r.target === id) }];
  }
  if (tail === "/backups") {
    if (backups.some((b) => b.workload === id && b.status === "queued")) return [409, {}];
    backups = [{ id: 10 + backups.length, workload: id, status: "queued", requested_at: T, bytes: null, removed_at: null }, ...backups];
    return [202, backups[0]];
  }
  const restore = /^\/backups\/(\d+)\/restore$/.exec(tail);
  if (restore) {
    assert.deepEqual(Object.keys(body), ["id"]);
    workloads.set(body.id, { id: body.id, replicas: 1, spec: found.spec, current_release: 1 });
    restores = [{ id: 5, backup: Number(restore[1]), source: id, target: body.id, status: "queued" }, ...restores];
    return [202, { restore: restores[0], workload: {} }];
  }
  throw new Error(`beklenmeyen motor çağrısı ${method} ${path}`);
}
globalThis.fetch = async (url, init = {}) => {
  const { host, pathname } = new URL(url);
  const method = init.method || "GET";
  if (host !== "engine.test") {
    coolifyCalls += 1;
    if (!coolifyAllowed) throw new Error(`ENGINE yolunda Coolify çağrısı: ${method} ${pathname}`);
    const reply = pathname.endsWith("/envs") ? coolifyEnvs : { status: "running:healthy", internal_db_url: null, image: "postgres:16-alpine", build_pack: "dockerfile" };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push(`${method} ${pathname}`);
  const [status, reply] = engineReply(method, pathname, body);
  return new Response(reply === null ? null : typeof reply === "string" ? reply : JSON.stringify(reply), { status });
};
const lines = [];
for (const level of ["log", "warn", "error"]) { const original = console[level]; console[level] = (...args) => { lines.push(args.map((a) => a?.stack ?? JSON.stringify(a) ?? "").join(" ")); original(...args); }; }

const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const { encrypt } = await import("../config/crypto.js");
const db = await import("./managed-databases.js");
const links = await import("./managed-database-links.js");
const { sweepSuspendedAccountResources } = await import("./suspended-resource-sweeper.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });

const users = [];
try {
  const [plan] = await owner`SELECT id FROM plans WHERE kind = 'CONTAINER' LIMIT 1`;
  const account = async () => {
    const [{ id: user }] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`engine-db-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
    users.push(user);
    return user;
  };
  const service = async (user) => (await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${user},${plan.id},0,'ACTIVE') RETURNING id`)[0].id;
  const app = async (user, serviceId, runtime = "ENGINE") => {
    const wid = `dv-${crypto.randomBytes(6).toString("hex")}`;
    workloads.set(wid, { id: wid, replicas: 1, current_release: 1, spec: { strategy: "railpack", limits: { memory_mb: 256 } } });
    const [{ id }] = await owner`INSERT INTO deployments(user_id,service_id,name,status,runtime,engine_workload_id,coolify_app_uuid)
      VALUES (${user},${serviceId},${`app-${wid}`},'LIVE',${runtime},${wid},${wid.slice(3)}) RETURNING id`;
    return { id, wid };
  };
  const user = await account(); const svc = await service(user); const shop = await app(user, svc);

  // Bayrak kapalı: yeni veritabanı COOLIFY'da açılır (motora istek yok); VALKEY yalnız motordadır.
  await assert.rejects(db.createManagedDatabase(user, svc, { name: "v", engine: "VALKEY" }), { code: "DATABASE_ENGINE_INVALID" });
  await assert.rejects(db.createManagedDatabase(user, svc, { name: "c", engine: "POSTGRESQL" }), (error) => !/^DATABASE_|^ENGINE_/.test(error.code ?? ""));
  assert.ok(coolifyCalls > 0); assert.equal(calls.length, 0);
  coolifyCalls = 0;

  // Oluşturma.
  process.env.ENGINE_NEW_DATABASES = "true";
  await assert.rejects(db.createManagedDatabase(user, svc, { name: "m", engine: "MYSQL" }), { code: "DATABASE_RUNTIME_UNSUPPORTED" });
  const created = await db.createManagedDatabase(user, svc, { name: "Shop", engine: "POSTGRESQL" });
  const [row] = await owner`SELECT * FROM managed_databases WHERE id = ${created.id}`;
  const wid = row.engine_workload_id; const secret = workloads.get(wid).password;
  assert.deepEqual([created.runtime, created.status, created.internal_endpoint.address], ["ENGINE", "PROVISIONING", `${wid}:5432`]);
  assert.deepEqual([row.coolify_uuid, row.username, row.database_name], [null, "postgres", "postgres"]);
  assert.match(secret, /^[A-Za-z0-9_-]{40}$/); assert.ok(!row.password_encrypted.includes(secret));
  assert.deepEqual(workloads.get(wid).spec, { database: { engine: "postgres", version: "16" }, limits: { memory_mb: 512, cpus: 0.5 } });
  assert.equal(schedules.get(wid).keep, 7); assert.match(schedules.get(wid).cron, /^\d+ 3 \* \* \*$/);
  await assert.rejects(db.createManagedDatabase(user, svc, { name: "shop", engine: "POSTGRESQL" }), { code: "DATABASE_NAME_TAKEN" });

  // Kurulum yarıda kalırsa ne satır ne iş yükü kalır; iş yükü silinemezse satır FAILED kalır.
  failNext = { match: (method, path) => path.endsWith("/deploy"), status: 503 };
  await assert.rejects(db.createManagedDatabase(user, svc, { name: "half", engine: "REDIS" }), { code: "ENGINE_HTTP_503" });
  assert.equal((await owner`SELECT 1 FROM managed_databases WHERE service_id = ${svc} AND name = 'half'`).length, 0);
  assert.equal(workloads.size, 2);
  failNext = { match: (method) => method === "POST", unreachable: true };
  await assert.rejects(db.createManagedDatabase(user, svc, { name: "lost", engine: "REDIS" }), { code: "ENGINE_UNREACHABLE" });
  const [lost] = await owner`SELECT id, status FROM managed_databases WHERE service_id = ${svc} AND name = 'lost'`;
  assert.equal(lost.status, "FAILED", "yanıtsız istekte kimlik kaybolmaz");
  await db.removeManagedDatabase(user, lost.id);

  // Durum, bağlantı bilgisi, log.
  assert.equal((await db.listManagedDatabases(user, svc)).databases[0].status, "RUNNING");
  assert.deepEqual(await db.managedDatabaseConnection(user, created.id), { uri: `postgresql://postgres:${secret}@${wid}:5432/postgres`, variable: "DATABASE_URL" });
  const logs = await db.managedDatabaseLogs(user, created.id, 50);
  assert.match(logs.logs, /database system is ready/); assert.ok(!logs.logs.includes("gizli"));

  // Durdur, başlat, yeniden başlat; bayrak kapalıyken durdurma çalışır, başlatma kodlu hata verir.
  process.env.ENGINE_RUNTIME_ENABLED = "false";
  assert.equal((await db.controlManagedDatabase(user, created.id, "stop")).status, "STOPPED");
  assert.equal(workloads.get(wid).replicas, 0);
  await assert.rejects(db.controlManagedDatabase(user, created.id, "start"), { code: "ENGINE_RUNTIME_DISABLED" });
  process.env.ENGINE_RUNTIME_ENABLED = "true";
  assert.equal((await db.controlManagedDatabase(user, created.id, "start")).status, "PROVISIONING");
  assert.equal(workloads.get(wid).replicas, 1);
  await db.listManagedDatabases(user, svc);
  await db.controlManagedDatabase(user, created.id, "restart");
  await db.listManagedDatabases(user, svc);
  assert.ok(calls.includes(`POST /v1/workloads/${wid}/restart`));

  // Motorda karşılığı olmayanlar.
  for (const refused of [
    () => db.issueManagedDatabaseSession(user, created.id), () => db.dumpManagedDatabase(user, created.id, {}), () => db.restoreManagedDatabase(user, created.id, {}, "Shop"),
    () => db.issueManagedRedisSession(user, created.id),
  ]) await assert.rejects(refused(), { code: "DATABASE_RUNTIME_UNSUPPORTED" });

  // Bağ: sahip, hizmet ve çalışma yeri denetimi motordan önce.
  const other = await account(); const otherSvc = await service(other); const foreign = await app(other, otherSvc);
  const second = await service(user); const sibling = await app(user, second); const onCoolify = await app(user, svc, "COOLIFY");
  // Ortak: başkasının projesini RLS'te görebilen kullanıcı onu kendi veritabanına bağlayamaz.
  await owner`INSERT INTO service_collaborators ${owner({ service_id: otherSvc, user_id: user, granted_by: other })}`;
  const patches = () => calls.filter((call) => call.startsWith("PATCH")).length;
  const before = patches();
  await assert.rejects(links.linkManagedDatabase(user, created.id, { deploymentId: foreign.id }), { code: "DATABASE_LINK_OWNER_MISMATCH" });
  await assert.rejects(links.linkManagedDatabase(other, created.id, { deploymentId: foreign.id }), { code: "DATABASE_NOT_FOUND" });
  await assert.rejects(links.linkManagedDatabase(user, created.id, { deploymentId: sibling.id }), { code: "DATABASE_LINK_SERVICE_MISMATCH" });
  await assert.rejects(links.linkManagedDatabase(user, created.id, { deploymentId: onCoolify.id }), { code: "DATABASE_LINK_APP_NOT_ON_ENGINE" });
  await assert.rejects(links.linkManagedDatabase(user, created.id, { deploymentId: "x' OR 1=1" }), { code: "DEPLOYMENT_NOT_FOUND" });
  for (const env of ["PORT", "1A", "A B", "", 5]) await assert.rejects(links.linkManagedDatabase(user, created.id, { deploymentId: shop.id, env }), { code: "DATABASE_LINK_ENV_INVALID" });
  assert.equal(patches(), before, "reddedilen bağ motora yazılmaz");
  assert.deepEqual(await links.linkManagedDatabase(user, created.id, { deploymentId: shop.id }), { deploymentId: shop.id, name: `app-${shop.wid}`, env: "DATABASE_URL", restartRequired: true });
  assert.deepEqual(workloads.get(shop.wid).spec, { strategy: "railpack", limits: { memory_mb: 256 }, databases: [{ id: wid, env: "DATABASE_URL" }] });
  await assert.rejects(links.linkManagedDatabase(user, created.id, { deploymentId: shop.id }), { code: "DATABASE_LINK_EXISTS" });
  assert.deepEqual(await links.managedDatabaseLinks(user, created.id), [{ deploymentId: shop.id, name: `app-${shop.wid}`, env: "DATABASE_URL" }]);
  await assert.rejects(db.removeManagedDatabase(user, created.id), { code: "DATABASE_LINKED" });

  // Yedek: zamanlama, elle yedek, liste.
  await db.enableManagedDatabaseBackup(user, created.id, {}); // zamanlama zaten uygun: yazma yok
  await db.runManagedDatabaseBackupNow(user, created.id);
  await assert.rejects(db.runManagedDatabaseBackupNow(user, created.id), { code: "BACKUP_ALREADY_RUNNING" });
  await assert.rejects(db.restoreManagedDatabaseFromBackup(user, created.id, "engine-10", { confirmation: "Shop" }), { code: "BACKUP_NOT_RESTORABLE" });
  backups = [{ ...backups[0], status: "succeeded", bytes: 2048 }, { id: 3, workload: wid, status: "succeeded", requested_at: T, removed_at: T }];
  const listed = await db.managedDatabaseBackups(user, created.id);
  assert.deepEqual([listed.supported, listed.policy.offsite.enabled, listed.schedules.length], [true, false, 1]);
  assert.deepEqual(listed.backups.map((b) => [b.id, b.status, b.sizeBytes, b.restorable]), [["engine-10", "success", 2048, true]]);

  // Geri yükleme yeni veritabanı açar; kaynağa yazma yok, parola bilinmiyor ve uydurulmuyor.
  for (const [id, confirmation, code] of [["engine-10", "yanlış", "RESTORE_CONFIRMATION_REQUIRED"], ["engine-99", "Shop", "BACKUP_NOT_FOUND"], ["abcdefgh", "Shop", "BACKUP_ID_INVALID"], ["engine-3", "Shop", "BACKUP_NOT_RESTORABLE"]]) {
    await assert.rejects(db.restoreManagedDatabaseFromBackup(user, created.id, id, { confirmation }), { code });
  }
  const restore = await db.restoreManagedDatabaseFromBackup(user, created.id, "engine-10", { confirmation: "Shop" });
  assert.deepEqual([restore.restoreId, restore.snapshotId, restore.createsNewDatabase, restore.database.runtime], ["5", null, true, "ENGINE"]);
  assert.notEqual(restore.database.id, created.id);
  assert.deepEqual((await db.managedDatabaseRestoreStatus(user, created.id, "5")).state, "running");
  restores = [{ ...restores[0], status: "succeeded", finished_at: T }];
  assert.deepEqual(await db.managedDatabaseRestoreStatus(user, created.id, "5"), { restoreId: "5", state: "success", finishedAt: T });
  await assert.rejects(db.managedDatabaseRestoreStatus(user, created.id, "6"), { code: "RESTORE_NOT_FOUND" });
  await assert.rejects(db.managedDatabaseConnection(user, restore.database.id), { code: "DATABASE_PASSWORD_UNAVAILABLE" });
  await assert.rejects(links.linkManagedDatabase(user, restore.database.id, { deploymentId: shop.id }), { code: "DATABASE_LINK_ENV_TAKEN" });

  // Kota geri yüklemede de geçerli (3): Shop + geri yüklenen + bir tane daha.
  await db.createManagedDatabase(user, svc, { name: "cache", engine: "VALKEY" });
  await assert.rejects(db.restoreManagedDatabaseFromBackup(user, created.id, "engine-10", { confirmation: "Shop" }), { code: "DATABASE_QUOTA_EXCEEDED" });

  // Yedek uçları motorda yokken açık kod; uzlaştırıcı ENGINE satırlarını gezer.
  backupsLive = false;
  for (const call of [() => db.managedDatabaseBackups(user, created.id), () => db.runManagedDatabaseBackupNow(user, created.id)]) await assert.rejects(call(), { code: "ENGINE_BACKUPS_UNAVAILABLE" });
  backupsLive = true; schedules.delete(wid);
  const alerts = [];
  const tour = await db.reconcileManagedDatabaseBackups({ alert: async (item) => alerts.push(item.code) });
  assert.ok(tour.checked >= 3 && tour.created >= 1, JSON.stringify(tour)); assert.ok(schedules.has(wid));

  // Hizmet kaynak havuzundaysa uygulaması ve bütün veritabanları aynı slice'ı gösterir; bayrak kapanınca alan kalkar.
  {
    const { reconcileServiceResources } = await import("./deployments.js");
    const { serviceCgroupParent } = await import("./deployment-resources.js");
    const mine = (await owner`SELECT engine_workload_id AS id FROM managed_databases WHERE service_id = ${svc} AND runtime = 'ENGINE'`)
      .map((item) => item.id).filter((id) => workloads.has(id)).concat(shop.wid);
    assert.ok(mine.length >= 3);
    const before = coolifyCalls; coolifyAllowed = true; // hizmette bir de Coolify uygulaması var
    const pools = () => [...new Set(mine.map((id) => workloads.get(id).spec.cgroup_parent))];
    Object.assign(process.env, { SERVICE_RESOURCE_POOLS_ENABLED: "true", COOLIFY_CGROUP_PARENT_SUPPORTED: "true", ENGINE_RESOURCE_POOLS_ENABLED: "true" });
    await owner`UPDATE services SET resource_pool_state = 'ACTIVE', resource_pool_activated_at = NOW() WHERE id = ${svc}`;
    await reconcileServiceResources(user, svc);
    assert.deepEqual(pools(), [serviceCgroupParent(svc)]);
    assert.equal(workloads.get(wid).spec.limits.memory_mb, 512, "veritabanının kendi sınırı kalır");
    process.env.ENGINE_RESOURCE_POOLS_ENABLED = "false";
    await reconcileServiceResources(user, svc);
    assert.deepEqual(pools(), [undefined]);
    await owner`UPDATE services SET resource_pool_state = 'DISABLED', resource_pool_activated_at = NULL WHERE id = ${svc}`;
    for (const key of ["SERVICE_RESOURCE_POOLS_ENABLED", "COOLIFY_CGROUP_PARENT_SUPPORTED", "ENGINE_RESOURCE_POOLS_ENABLED"]) delete process.env[key];
    coolifyAllowed = false; coolifyCalls = before;
  }

  // Motor hatası kodla yüzeye çıkar; satır silinmez.
  await links.unlinkManagedDatabase(user, created.id, shop.id);
  assert.deepEqual(workloads.get(shop.wid).spec.databases, []);
  await assert.rejects(links.unlinkManagedDatabase(user, created.id, shop.id), { code: "DATABASE_LINK_NOT_FOUND" });
  failNext = { match: (method) => method === "DELETE", status: 500 };
  await assert.rejects(db.removeManagedDatabase(user, created.id), { code: "ENGINE_HTTP_500" });
  assert.equal((await owner`SELECT 1 FROM managed_databases WHERE id = ${created.id}`).length, 1);

  // Askıdaki hesabın çalışan motor veritabanı süpürülür.
  await owner`UPDATE users SET status = 'SUSPENDED' WHERE id = ${user}`;
  coolifyAllowed = true; // aynı hesabın projelerinin Coolify kopyası da denetlenir
  const swept = await sweepSuspendedAccountResources({ userId: user });
  coolifyAllowed = false; coolifyCalls = 0;
  assert.deepEqual(swept.failed, []); assert.equal(workloads.get(wid).replicas, 0);
  await owner`UPDATE users SET status = 'ACTIVE' WHERE id = ${user}`;

  // Hizmet silme: bağlı veritabanı önce ayrılır, sonra silinir; log temizlik kaydı iş yükü adıyla açılır.
  await links.linkManagedDatabase(user, created.id, { deploymentId: shop.id, env: "POSTGRES_URL" });
  await owner`UPDATE services SET status = 'CANCELLED' WHERE id = ${svc}`;
  await db.removeAllManagedDatabasesForService(user, svc);
  await owner`UPDATE services SET status = 'ACTIVE' WHERE id = ${svc}`;
  assert.equal((await owner`SELECT 1 FROM managed_databases WHERE service_id = ${svc}`).length, 0);
  assert.ok(!workloads.has(wid));
  assert.equal((await owner`SELECT 1 FROM deleted_app_logs WHERE app_uuid = ${wid}`).length, 1);
  assert.equal(coolifyCalls, 0, "ENGINE işlemleri Coolify'a düşmez");

  // COOLIFY satırı: motora tek istek gitmez.
  coolifyAllowed = true;
  const [legacy] = await owner`INSERT INTO managed_databases(user_id,service_id,name,engine,database_name,username,password_encrypted,coolify_uuid,status)
    VALUES (${user},${svc},'eski','POSTGRESQL','eski','deployvera',${encrypt("eski-parola", "managed_databases.password")},${crypto.randomBytes(12).toString("hex")},'RUNNING') RETURNING *`;
  assert.equal(legacy.runtime, "COOLIFY");
  calls.length = 0;
  await db.controlManagedDatabase(user, legacy.id, "restart");
  assert.match((await db.managedDatabaseConnection(user, legacy.id)).uri, new RegExp(`@dv-${legacy.coolify_uuid}:5432/eski$`));
  await assert.rejects(links.linkManagedDatabase(user, legacy.id, { deploymentId: shop.id }), { code: "DATABASE_LINK_ENGINE_ONLY" });

  // Hazırlık raporu: iç adres aynı sahibin veritabanıysa adı ve taşınabilirliği görünür, başkasınınki belli edilmez.
  const theirs = crypto.randomBytes(12).toString("hex");
  await owner`INSERT INTO managed_databases(user_id,service_id,name,engine,database_name,username,password_encrypted,coolify_uuid,status)
    VALUES (${other},${otherSvc},'yabancı','POSTGRESQL','y','deployvera','x',${theirs},'RUNNING')`;
  coolifyEnvs = [{ key: "DATABASE_URL", value: `postgres://u:eski-parola@${legacy.coolify_uuid}:5432/eski` }, { key: "OTHER_URL", value: `postgres://u:p@${theirs}:5432/y` }];
  const { deploymentReadinessReport } = await import("./deployments.js");
  const report = deploymentReadinessReport(async () => [{ id: onCoolify.id, name: "app", user_id: user }]);
  let view; do { view = await report(); await new Promise((resolve) => setTimeout(resolve, 20)); } while (!view.complete);
  const address = view.deployments[0].blockers.find((blocker) => blocker.code === "INTERNAL_NETWORK_ADDRESS");
  assert.deepEqual(address.databases, [{ env: "DATABASE_URL", name: "eski", engine: "POSTGRESQL", version: "16", movable: true }]);
  for (const hidden of ["yabancı", theirs, legacy.coolify_uuid, "eski-parola"]) assert.ok(!JSON.stringify(view).includes(hidden));

  await db.removeManagedDatabase(user, legacy.id);
  assert.deepEqual(calls, []); assert.ok(coolifyCalls >= 3);

  // Şema: kimliksiz ENGINE satırı ve parolasız COOLIFY satırı yazılamaz.
  await assert.rejects(owner`INSERT INTO managed_databases(user_id,service_id,name,engine,database_name,username,password_encrypted,runtime) VALUES (${user},${svc},'x','REDIS','x','default','y','ENGINE')`, { code: "23514" });
  await assert.rejects(owner`INSERT INTO managed_databases(user_id,service_id,name,engine,database_name,username) VALUES (${user},${svc},'x','REDIS','x','default')`, { code: "23514" });

  const printed = lines.join("\n");
  for (const value of [secret, "motor-belirteci", "eski-parola"]) assert.ok(!printed.includes(value), "log sır taşımaz");
  console.log("engine-databases integration: OK");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const id of users) {
    await owner`DELETE FROM managed_databases WHERE user_id = ${id}`;
    await owner`DELETE FROM deployments WHERE user_id = ${id}`;
    await owner`DELETE FROM users WHERE id = ${id}`;
  }
  await owner.end(); await sql.end(); redis.disconnect?.(); redis.destroy?.();
  process.exit(process.exitCode ?? 0);
}

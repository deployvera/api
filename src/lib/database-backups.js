// Müşteri veritabanı yedekleri: Coolify'ın yerel zamanlanmış yedeklerini (yukarı akış önce) sarar.
//  - Her PostgreSQL/MySQL/MongoDB veritabanında günlük yedek zorunlu ve her zaman açıktır (ensureDatabaseBackup).
//  - Geri yükleme Coolify'ın yerel içe aktarma API'siyle yapılır (POST /databases/{uuid}/imports); dosya yolu
//    istemciden gelmez, yalnız bu veritabanının kendi yürütme listesinden seçilir.
//  - Redis'in Coolify yedeği yoktur (StandaloneRedis::isBackupSolutionAvailable() === false); panel bunu açıkça söyler.
import {
  backupSupported, REDIS_NOT_BACKED_UP, backupConfig, publicPolicy, desiredScheduleBody, schedulePatch,
  classifyExecutions, backupHealth, backupPathFor, isDumpAll,
} from "./database-backup-policy.js";

const fail = (code, message) => Object.assign(new Error(message), { code });
const asList = (value) => (Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : []);
const BACKUP_ID = /^[A-Za-z0-9_-]{8,64}$/;
const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ownRow(userId, id, findOwn) {
  const row = await findOwn(userId, id);
  if (!row || String(row.user_id) !== String(userId)) throw fail("DATABASE_NOT_FOUND", "Database not found");
  if (!row.coolify_uuid) throw fail("DATABASE_CONNECTION_PENDING", "Database is provisioning");
  return row;
}
async function owned(userId, id, findOwn) {
  const row = await ownRow(userId, id, findOwn);
  if (!backupSupported(row)) throw fail("BACKUP_ENGINE_UNSUPPORTED", "Backups are not available for this engine");
  return row;
}

// Yalnız operasyonel alanlar; dosya yolu, ileti ve S3 ayrıntısı müşteriye gitmez.
export const publicSchedule = (b) => ({
  id: String(b.uuid),
  enabled: b.enabled !== false,
  frequency: b.frequency ?? null,
  retentionCount: b.database_backup_retention_amount_locally ?? null,
});
export const publicExecution = (e) => ({
  id: String(e.uuid),
  status: String(e.status ?? "unknown"),
  sizeBytes: Number.isFinite(Number(e.size)) && e.size !== null && e.size !== "" ? Number(e.size) : null,
  createdAt: e.created_at ?? null,
});
const publicBackup = ({ filename: _filename, scheduleUuid: _scheduleUuid, ...rest }) => rest;

async function loadState(row, deps) {
  const config = deps.config ?? backupConfig();
  const schedules = asList(await deps.listBackups(row.coolify_uuid));
  const raw = [];
  for (const schedule of schedules.slice(0, 3)) {
    const result = await deps.listExecutions(row.coolify_uuid, schedule.uuid);
    raw.push(...asList(result?.executions ?? result).map((execution) => ({ ...execution, scheduleUuid: schedule.uuid })));
  }
  raw.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const items = classifyExecutions(raw, { config, offsiteSince: row.backup_offsite_since ?? null });
  items.forEach((item, index) => { item.scheduleUuid = raw[index].scheduleUuid; });
  const health = backupHealth(items, { scheduleExists: schedules.length > 0, now: (deps.now ?? Date.now)(), config, databaseCreatedAt: row.created_at });
  return { config, schedules, raw, items, health };
}

export async function readDatabaseBackups(userId, id, deps) {
  const row = await ownRow(userId, id, deps.findOwn);
  const engine = String(row.engine).toUpperCase();
  if (engine === "REDIS" && !backupSupported(row)) {
    return { engine, supported: false, reason: "redis_not_backed_up", message: REDIS_NOT_BACKED_UP, backups: [], schedules: [], executions: [], fetchedAt: new Date().toISOString() };
  }
  if (!backupSupported(row)) throw fail("BACKUP_ENGINE_UNSUPPORTED", "Backups are not available for this engine");
  const { config, schedules, items, health } = await loadState(row, deps);
  return {
    engine,
    supported: true,
    policy: publicPolicy(config),
    ...health,
    backups: items.slice(0, 60).map(publicBackup),
    // Eski panel sürümüyle uyumluluk (yayın penceresi): önceki yanıtın alanları.
    schedules: schedules.map(publicSchedule),
    executions: items.slice(0, 20).map(({ id: eid, status, sizeBytes, createdAt }) => ({ id: eid, status, sizeBytes, createdAt })),
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Zamanlama yoksa oluşturur, politikadan sapmışsa düzeltir; idempotenttir. `dryRun` hiçbir şey yazmaz.
 * Dönüş: { action: created|updated|ok|unsupported, fields?, scheduleId?, offsiteActive }.
 */
export async function ensureDatabaseBackup(row, deps, { backupNow = false, dryRun = false } = {}) {
  const config = deps.config ?? backupConfig();
  if (!row?.coolify_uuid) throw fail("DATABASE_CONNECTION_PENDING", "Database is provisioning");
  if (!backupSupported(row)) return { action: "unsupported", offsiteActive: false };
  const offsiteActive = Boolean(config.s3StorageUuid);
  const schedules = asList(await deps.listBackups(row.coolify_uuid));
  if (schedules.length === 0) {
    const body = { ...desiredScheduleBody(config, row.coolify_uuid), ...(backupNow ? { backup_now: true } : {}) };
    if (dryRun) return { action: "created", fields: Object.keys(body), offsiteActive, dryRun: true };
    const created = await deps.createBackup(row.coolify_uuid, body);
    return { action: "created", scheduleId: created?.uuid ? String(created.uuid) : null, offsiteActive };
  }
  const primary = schedules[0];
  const patch = schedulePatch(primary, config, row.coolify_uuid);
  if (Object.keys(patch).length === 0) return { action: "ok", scheduleId: String(primary.uuid), offsiteActive };
  if (dryRun) return { action: "updated", fields: Object.keys(patch), scheduleId: String(primary.uuid), offsiteActive, dryRun: true };
  await deps.updateBackup(row.coolify_uuid, primary.uuid, patch);
  return { action: "updated", fields: Object.keys(patch), scheduleId: String(primary.uuid), offsiteActive };
}

/** Eski "yedeği aç" ucu: artık yalnız politikayı uygular (kapatma yolu yoktur). */
export async function enableDatabaseBackup(userId, id, _input, deps) {
  const row = await owned(userId, id, deps.findOwn);
  const result = await ensureDatabaseBackup(row, deps, { backupNow: String(row.status) === "RUNNING" });
  return { id: result.scheduleId ?? null, frequency: "daily", retentionCount: (deps.config ?? backupConfig()).localKeep, action: result.action };
}

/** Elle "şimdi yedekle": zamanlama varsa yalnız backup_now tetiklenir (tamamlanması beklenmez); yoksa oluşturulup hemen çalıştırılır. */
export async function runDatabaseBackupNow(userId, id, deps) {
  const row = await owned(userId, id, deps.findOwn);
  if (String(row.status) !== "RUNNING") throw fail("DATABASE_NOT_RUNNING", "Database is not running");
  const schedules = asList(await deps.listBackups(row.coolify_uuid));
  if (schedules.length === 0) {
    const result = await ensureDatabaseBackup(row, deps, { backupNow: true });
    return { started: true, scheduleId: result.scheduleId ?? null };
  }
  const scheduleId = String(schedules[0].uuid);
  const result = await deps.listExecutions(row.coolify_uuid, scheduleId);
  const latest = asList(result?.executions ?? result)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  if (latest && String(latest.status) === "running") throw fail("BACKUP_ALREADY_RUNNING", "A backup is already running");
  await deps.updateBackup(row.coolify_uuid, scheduleId, { backup_now: true });
  return { started: true, scheduleId };
}

export function restoreRequestTicket(row, backupId, note) {
  const body = [
    `Yedekten geri yükleme isteği`,
    `Veritabanı: ${row.name ?? row.id} (${row.engine})`,
    `Yedek: ${String(backupId).slice(0, 64)}`,
    note ? `Not: ${String(note).slice(0, 1000)}` : "",
    row.runtime === "ENGINE"
      ? "Geri yükleme yeni bir veritabanı açar; mevcut veritabanına dokunulmaz."
      : "Geri yükleme mevcut verinin üzerine yazar; işlemden önce güncel yedek alınır.",
  ].filter(Boolean).join("\n");
  return { department: "TECHNICAL", priority: "HIGH", subject: `Yedekten geri yükleme: ${row.name ?? row.engine}`, message: body, serviceId: row.service_id ?? null };
}

export async function requestDatabaseRestore(userId, id, input, { findOwn, createTicket }) {
  const row = await owned(userId, id, findOwn);
  if (!input?.backupId || !BACKUP_ID.test(String(input.backupId))) throw fail("BACKUP_ID_INVALID", "Backup id is required");
  return createTicket(userId, restoreRequestTicket(row, input.backupId, input.note));
}

/** Geri yüklemeden hemen önce güvenlik anlık görüntüsü: aynı zamanlamayla "şimdi yedekle", yeni başarılı kayıt beklenir. */
async function snapshotBeforeRestore(row, state, target, deps) {
  const rank = state.items.filter((item) => item.status === "success").findIndex((item) => item.id === target.id);
  // Yeni yedek yerel saklamayı bir adım kaydırır: hedef yalnız sunucuda ve en eski yerel yedekse silinirdi.
  if (target.onServer && !target.offsite && rank >= state.config.localKeep - 1) {
    throw fail("PRE_RESTORE_SNAPSHOT_WOULD_EVICT", "A safety snapshot would remove the selected backup");
  }
  const known = new Set(state.raw.map((execution) => String(execution.uuid)));
  const scheduleUuid = target.scheduleUuid ?? state.schedules[0]?.uuid;
  await deps.updateBackup(row.coolify_uuid, scheduleUuid, { backup_now: true });
  const sleep = deps.sleep ?? sleepDefault;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.snapshotTimeoutMs ?? 120_000);
  while (now() < deadline) {
    await sleep(deps.snapshotPollMs ?? 3000);
    const result = await deps.listExecutions(row.coolify_uuid, scheduleUuid);
    const fresh = asList(result?.executions ?? result).find((execution) => !known.has(String(execution.uuid)));
    if (!fresh) continue;
    const status = String(fresh.status ?? "").toLowerCase();
    if (status === "success") return String(fresh.uuid);
    if (status === "failed") throw fail("PRE_RESTORE_SNAPSHOT_FAILED", "The safety snapshot failed");
  }
  throw fail("PRE_RESTORE_SNAPSHOT_TIMEOUT", "The safety snapshot did not finish in time");
}

/**
 * Zamanlanmış herhangi bir yedekten geri yükler. Yetki: veritabanı çağıranındır (satır sahibi) ve yedek kimliği
 * yalnız bu veritabanının kendi yürütme listesinden çözülür. Yeniden kimlik doğrulama ve veritabanı adı onayı
 * çağıran katmanda/burada zorunludur.
 */
export async function restoreFromScheduledBackup(userId, id, backupId, input, deps) {
  const row = await owned(userId, id, deps.findOwn);
  if (!input?.confirmation || ![row.name, row.database_name].filter(Boolean).includes(String(input.confirmation))) {
    throw fail("RESTORE_CONFIRMATION_REQUIRED", "Type the database name to confirm");
  }
  if (!backupId || !BACKUP_ID.test(String(backupId))) throw fail("BACKUP_ID_INVALID", "Backup id is required");
  if (String(row.status) !== "RUNNING") throw fail("DATABASE_NOT_RUNNING", "The database must be running to restore");

  const state = await loadState(row, deps);
  const target = state.items.find((item) => item.id === String(backupId));
  if (!target) throw fail("BACKUP_NOT_FOUND", "Backup not found");
  if (!target.restorable) throw fail("BACKUP_NOT_RESTORABLE", "This backup cannot be restored");
  const path = backupPathFor(target.filename, row.coolify_uuid);
  if (!path) throw fail("BACKUP_NOT_RESTORABLE", "This backup cannot be restored");

  const lock = deps.lock ? await deps.lock.acquire(`db-restore:${row.id}`) : "none";
  if (!lock) throw fail("RESTORE_IN_PROGRESS", "A restore is already running for this database");
  try {
    let snapshotId = null;
    if (input.skipSnapshot !== true) snapshotId = await snapshotBeforeRestore(row, state, target, deps);

    const candidates = [];
    if (target.onServer) candidates.push({ source: "server", path });
    if (target.offsite && state.config.s3StorageUuid) candidates.push({ source: "s3", s3_storage_uuid: state.config.s3StorageUuid, path: path.replace(/^\/+/, "") });
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const started = await deps.startImport(row.coolify_uuid, { ...candidate, dump_all: isDumpAll(path), replace_existing: true, keep_owners: false });
        if (started?.id === undefined || started?.id === null) throw fail("RESTORE_FAILED", "Restore did not start");
        // Durum yalnız bu kayıtla okunur: Coolify etkinlik kimliği tek başına yetki sayılmaz.
        await deps.recordRestore?.(String(started.id), { userId: String(userId), databaseId: String(row.id) });
        return { restoreId: String(started.id), source: candidate.source, snapshotId, backupId: target.id };
      } catch (error) {
        if (error?.status === 409) throw fail("RESTORE_IN_PROGRESS", "A restore or start is already running for this database");
        lastError = error;
      }
    }
    throw lastError ?? fail("BACKUP_NOT_RESTORABLE", "This backup cannot be restored");
  } finally {
    await deps.lock?.release?.(`db-restore:${row.id}`, lock);
  }
}

/** Başlamış geri yüklemenin durumu; ham çıktı müşteriye gitmez. */
export async function readRestoreStatus(userId, id, activityId, deps) {
  const row = await owned(userId, id, deps.findOwn);
  if (!/^\d{1,12}$/.test(String(activityId))) throw fail("RESTORE_ID_INVALID", "Restore id is invalid");
  const record = await deps.lookupRestore?.(String(activityId));
  if (!record || record.userId !== String(userId) || record.databaseId !== String(row.id)) {
    throw fail("RESTORE_NOT_FOUND", "Restore not found");
  }
  const result = await deps.getImport(row.coolify_uuid, activityId);
  const status = String(result?.status ?? "").toLowerCase();
  const terminal = ["finished", "error", "killed", "cancelled", "closed"].includes(status);
  const succeeded = status === "finished" && Number(result?.exit_code ?? 0) === 0;
  return { restoreId: String(activityId), state: !terminal ? "running" : succeeded ? "success" : "failed", finishedAt: terminal ? result?.finished_at ?? null : null };
}

/**
 * Kendi motorumuzda çalışan yönetilen veritabanları (managed_databases.runtime = 'ENGINE'). managed-databases.js sahiplik, kota ve
 * kilidi denetler; buradaki işlevler yalnız motorla konuşur. ENGINE satırının Coolify kopyası yoktur: hiçbir yol Coolify'a düşmez.
 *
 * - Veritabanına yalnız ona bağlanmış motor uygulamaları ulaşır (bağ başına ayrı ağ). Platformun kendisi, Adminer ve döküm araçları ulaşamaz.
 * - Durdurma, silme ve silme için bağ koparma ENGINE_RUNTIME_ENABLED kapalıyken de çalışır (runtime.js `holder`).
 * - Yedekler Coolify zamanlaması biçimine çevrilir; böylece yedek politikası, listeleme ve uzlaştırıcı tek koddur.
 * - Motor dış kopya tutmaz; müşteriye yalnız motordaki son N yedek söylenir.
 */
import { backupConfig } from "./database-backup-policy.js";
import { buildIdOf, enginePoolSpec, engineRuntimeEnabled, mapEngineStatus, memoryMb, releaseIdOf } from "./engine-runtime.js";
import { engine, holder, stopWorkload } from "./runtime.js";

/** Yeni ENGINE veritabanının motordaki türü ve sürümü. */
const NEW_DATABASE = Object.freeze({
  POSTGRESQL: { engine: "postgres", version: "16" },
  REDIS: { engine: "redis", version: "7.2" },
  VALKEY: { engine: "valkey", version: "9" },
});
export const engineSupportsDatabase = (type) => Object.hasOwn(NEW_DATABASE, type);
export const isEngineDatabase = (row) => row?.runtime === "ENGINE";
/** Yeni veritabanı motorda mı açılsın; varsayılan hayır. Mevcut satırları etkilemez. */
export const newDatabasesOnEngine = (env = process.env) => env.ENGINE_NEW_DATABASES === "true" && engineRuntimeEnabled(env);

const fail = (code, message) => Object.assign(new Error(message), { code });
/** Açılışta 409: kimlik başka bir iş yükünde ya da motor yarım kalanı kendisi sildi; çağıran o kimliği silmeye kalkmamalı. */
const notOurs = (error) => { throw error?.status === 409 ? Object.assign(error, { notOurs: true }) : error; };

// ---------------------------------------------------------------- yaşam ---

/** İş yükünü kurar ve ilk sürümü kuyruğa alır. Parola yalnız istek gövdesindedir; motor onu geri vermez. `slice`: hizmetin ortak kaynak havuzu. */
export async function createEngineDatabase(row, password, slice = null) {
  await engine().createWorkload({
    id: row.engine_workload_id, password, replicas: 0,
    spec: {
      database: NEW_DATABASE[row.engine],
      // Havuz yalnız ENGINE_RESOURCE_POOLS_ENABLED açıkken ve hizmet havuza alınmışsa uygulanır; veritabanının kendi sınırı her durumda dardır.
      ...enginePoolSpec(slice),
      limits: { memory_mb: memoryMb(process.env.MANAGED_DATABASE_MEMORY_LIMIT) ?? 512, cpus: Number(process.env.MANAGED_DATABASE_CPU_LIMIT) || 0.5 },
    },
  }).catch(notOurs);
  await engine().deploy(row.engine_workload_id);
}

/** Hizmetin havuzu değişince veritabanı da aynı havuzu gösterir; sonraki yeniden başlatmada geçerli olur. */
export async function syncEngineDatabasePool(row, slice) {
  const { spec } = await engine().getWorkload(row.engine_workload_id);
  const { cgroup_parent: current, ...kept } = spec;
  const wanted = enginePoolSpec(slice);
  if (current !== wanted.cgroup_parent) await engine().patchWorkload(row.engine_workload_id, { spec: { ...kept, ...wanted } });
}

export async function controlEngineDatabase(row, action) {
  const id = row.engine_workload_id;
  if (action === "stop") return stopWorkload(row);
  if (action === "restart") return engine().restart(id);
  // Hiç yayınlanmamış (ilk dağıtımı yarım kalmış) veritabanında "başlat" ilk dağıtımdır.
  return (await engine().getWorkload(id))?.current_release == null ? engine().deploy(id) : engine().start(id);
}

const STATUS = { QUEUED: "PROVISIONING", BUILDING: "PROVISIONING", STARTING: "PROVISIONING", LIVE: "RUNNING", STOPPED: "STOPPED", FAILED: "FAILED" };
/** Panel durumu; karar verecek veri yoksa null. */
export async function engineDatabaseStatus(row) {
  const [workload, releases] = await Promise.all([engine().getWorkload(row.engine_workload_id), engine().listReleases(row.engine_workload_id, 3)]);
  return STATUS[mapEngineStatus({ workload, releases })?.status] ?? null;
}

export const engineDatabaseLogs = (_kind, workloadId, lines) => engine().logs(workloadId, lines);

// ------------------------------------------------------- uygulama bağı ---

const MAX_LINKS = 8;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const validLinkEnv = (name) => typeof name === "string" && ENV_NAME.test(name) && name !== "PORT";

/** PATCH spec'i bütünüyle değiştirir: `change` mevcut bağ listesinden yenisini üretir, spec'in kalanı korunur. */
async function changeLinks(client, app, change) {
  const { spec } = await client.getWorkload(app.engine_workload_id);
  const databases = change(spec?.databases ?? []);
  await client.patchWorkload(app.engine_workload_id, { spec: { ...spec, databases } });
}

/** Ağ hemen açılır; değişken uygulamanın sonraki dağıtımında ya da yeniden başlatmasında gelir. Sahiplik ÖNCEDEN denetlenmiş olmalı. */
export const linkEngineDatabase = (app, row, env) => changeLinks(engine(), app, (links) => {
  if (links.some((link) => link.id === row.engine_workload_id)) throw fail("DATABASE_LINK_EXISTS", "Bu veritabanı bu projeye zaten bağlı");
  if (links.some((link) => link.env === env)) throw fail("DATABASE_LINK_ENV_TAKEN", "Bu değişken adı projenin başka bir veritabanı bağında kullanılıyor");
  if (links.length >= MAX_LINKS) throw fail("DATABASE_LINK_LIMIT", `Bir projeye en fazla ${MAX_LINKS} veritabanı bağlanabilir`);
  return [...links, { id: row.engine_workload_id, env }];
});

export const unlinkEngineDatabase = (app, row) => changeLinks(holder(), app, (links) => {
  const kept = links.filter((link) => link.id !== row.engine_workload_id);
  if (kept.length === links.length) throw fail("DATABASE_LINK_NOT_FOUND", "Bu veritabanı bu projeye bağlı değil");
  return kept;
});

/** Verilen uygulamalardan bu veritabanına bağlı olanlar: [{ app, env }]. Motorda bulunmayan iş yükü bağlı sayılmaz. */
export async function engineDatabaseLinks(apps, row) {
  const found = await Promise.all(apps.map(async (app) => {
    const workload = await holder().getWorkload(app.engine_workload_id).catch((error) => { if (error?.status !== 404) throw error; return null; });
    const link = (workload?.spec?.databases ?? []).find((item) => item.id === row.engine_workload_id);
    return link ? [{ app, env: link.env ?? null }] : [];
  }));
  return found.flat();
}

// -------------------------------------------------------------- yedek ---

const SCHEDULE_ID = "engine-schedule";
const EXECUTION_STATUS = { queued: "running", running: "running", succeeded: "success", failed: "failed" };
const RESTORE_STATUS = { succeeded: "finished", failed: "error" };

/** Yedek uçları motorda henüz yayında değilse (yol yok ya da belirteç kapsamı dışında) bunu açıkça söyler. */
const backupApi = async (promise) => {
  try { return await promise; } catch (error) {
    if ([403, 404, 405].includes(error?.status)) throw fail("ENGINE_BACKUPS_UNAVAILABLE", "Motorda yedekleme henüz kullanılamıyor");
    throw error;
  }
};
const overview = (id) => backupApi(engine().databaseBackups(id));

async function runBackup(id) {
  try { return await backupApi(engine().runDatabaseBackup(id)); } catch (error) {
    // Çağıranlar veritabanının çalıştığını denetler; kalan 409 nedeni süren yedektir.
    if (error?.status === 409) throw fail("BACKUP_ALREADY_RUNNING", "A backup is already running");
    throw error;
  }
}

/** Motor zamanlamasını Coolify alan adlarıyla okur/yazar (database-backups.js ve uzlaştırıcı tek biçim bilir). */
async function writeSchedule(id, body, current = {}) {
  const { backup_now: backupNow, ...change } = body;
  if (Object.keys(change).length) {
    await backupApi(engine().putDatabaseBackupSchedule(id, {
      cron: change.frequency ?? current?.cron,
      keep: change.database_backup_retention_amount_locally ?? current?.keep,
      enabled: change.enabled ?? current?.enabled ?? true,
    }));
  }
  if (backupNow) await runBackup(id);
  return { uuid: SCHEDULE_ID };
}

export const engineBackupConfig = (env = process.env) => ({ ...backupConfig(env), s3StorageUuid: null, hostOffsite: false });

/** database-backups.js bağımlılıkları; kimlik motordaki iş yüküdür. */
export const engineBackupDeps = () => ({
  config: engineBackupConfig(),
  listBackups: async (id) => {
    const { schedule } = await overview(id);
    return schedule ? [{ uuid: SCHEDULE_ID, enabled: schedule.enabled, frequency: schedule.cron, database_backup_retention_amount_locally: schedule.keep }] : [];
  },
  // Dosyası silinmiş yedek listelenmez: geri yüklenemez.
  listExecutions: async (id) => (await overview(id)).backups.filter((backup) => !backup.removed_at).map((backup) => ({
    uuid: buildIdOf(backup.id), status: EXECUTION_STATUS[backup.status] ?? "unknown", size: backup.bytes ?? null, created_at: backup.requested_at,
  })),
  createBackup: writeSchedule,
  updateBackup: async (id, _scheduleId, patch) => writeSchedule(id, patch, (await overview(id)).schedule),
  getImport: async (id, restoreId) => {
    const restore = (await overview(id)).restores.find((item) => String(item.id) === String(restoreId) && item.source === id);
    if (!restore) throw fail("RESTORE_NOT_FOUND", "Restore not found");
    return { status: RESTORE_STATUS[restore.status] ?? "running", finished_at: restore.finished_at ?? null };
  },
});

/** Seçilen yedeğin motordaki numarası; yoksa ya da dosyası yoksa kodlu hata. */
export async function restorableEngineBackup(row, backupId) {
  const number = releaseIdOf(backupId);
  if (!number) throw fail("BACKUP_ID_INVALID", "Backup id is required");
  const backup = (await overview(row.engine_workload_id)).backups.find((item) => Number(item.id) === number);
  if (!backup) throw fail("BACKUP_NOT_FOUND", "Backup not found");
  if (backup.status !== "succeeded" || backup.removed_at) throw fail("BACKUP_NOT_RESTORABLE", "This backup cannot be restored");
  return number;
}

/** Yedeği YENİ bir veritabanına açar; kaynak yalnız okunur. Dönüş: motorun geri yükleme numarası. */
export async function restoreIntoNewEngineDatabase(row, number, targetWorkloadId) {
  const { restore } = await backupApi(engine().restoreDatabaseBackup(row.engine_workload_id, number, targetWorkloadId)).catch(notOurs);
  return String(restore.id);
}

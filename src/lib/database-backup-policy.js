// Müşteri veritabanı yedek politikası: saf kurallar (G/Ç yok). Yedek Coolify'ın yerel zamanlanmış yedeğidir
// (yukarı akış önce, docs/ops/COOLIFY_UPSTREAM.md); burada yalnız "hangi ayarlarla" ve "ne durumda" kararı verilir.
//
// Coolify 4.7.10 davranışı (kaynak: app/Jobs/DatabaseBackupJob.php, bootstrap/helpers/databases.php removeOldBackups):
//  - Yerel saklama: `..._amount_locally` (en yeni N başarılı yürütme) ve `..._days_locally`; 0 = o kural kapalı.
//  - S3 saklama: `..._amount_s3` / `..._days_s3`; gün, bugüne değil o veritabanının EN YENİ yürütmesine göre sayılır
//    (yedekler durursa eskiler silinmez; güvenli yön).
//  - Yerel dosyası silinen ama S3 kopyası yaşayan yürütmenin kaydı listede kalır (`local_storage_deleted`).
//  - Yürütme kaydı API'de yalnız uuid, filename, size, created_at, message, status verir; yerel/S3 durumu verilmez.
export const SUPPORTED_BACKUP_ENGINES = new Set(["POSTGRESQL", "MYSQL", "MONGODB"]);
/** Motorda çalışan her veritabanı (Redis/Valkey dahil) yedeklenir; Coolify'da yalnız yukarıdakiler. */
export const backupSupported = (row) => row?.runtime === "ENGINE" || SUPPORTED_BACKUP_ENGINES.has(String(row?.engine).toUpperCase());
export const REDIS_NOT_BACKED_UP = "Redis is not backed up";

/** Günlük zamanlama: her gün 03:MM; MM veritabanı uuid'inden türetilir (16+ yedeğin aynı dakikada disk yüklememesi için). */
export const DAILY_CRON = /^(?:[0-5]?\d) 3 \* \* \*$/;
export function dailyCron(uuid) {
  let hash = 0;
  for (const char of String(uuid ?? "")) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `${hash % 60} 3 * * *`;
}

const intFrom = (value, fallback, min, max) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
};

/** Ortamdan yedek ayarları. S3 hedefi Coolify'daki mevcut bir S3 Storage'ın uuid'idir (kimlik bilgisi bizde değil). */
export function backupConfig(env = process.env) {
  const storage = String(env.BACKUP_S3_STORAGE_UUID ?? "").trim();
  return {
    automation: env.DB_BACKUP_AUTOMATION !== "false",
    localKeep: intFrom(env.DB_BACKUP_LOCAL_KEEP, 7, 1, 30),
    offsiteDays: intFrom(env.DB_BACKUP_OFFSITE_DAYS, 30, 1, 365),
    s3StorageUuid: /^[A-Za-z0-9_-]{8,64}$/.test(storage) ? storage : null,
    // Sunucu dışı kopya Coolify S3'ünde değil, host'un gecelik rclone yedeğinde (deployvera-offsite-backup, 90 gün): "yapılandırılmamış" uyarısı verilmez.
    hostOffsite: env.DB_BACKUP_OFFSITE_MODE === "host-rclone",
    // Host rclone yedeğinin saklama süresi (deployvera-offsite-backup OFFSITE_RETENTION_DAYS, varsayılan 90).
    hostOffsiteDays: intFrom(env.DB_BACKUP_HOST_OFFSITE_DAYS, 90, 1, 365),
    // En geç bu kadar saat içinde başarılı yürütme yoksa "gecikmiş" sayılır (günlük zamanlama + pay).
    staleHours: intFrom(env.DB_BACKUP_STALE_HOURS, 36, 26, 168),
  };
}

/**
 * Müşteriye gösterilen gerçek saklama süresi. Host rclone modunda gecelik şifreli kopya sunucu dışında tutulur
 * (panel "kapalı" dememeli); ama o kopyadan self-servis geri yükleme yok, bu yüzden geri yüklenebilir pencere yerel N kalır.
 */
export const publicPolicy = (config) => ({
  frequency: "daily",
  onServerCount: config.localKeep,
  offsite: config.s3StorageUuid
    ? { enabled: true, retentionDays: config.offsiteDays }
    : config.hostOffsite ? { enabled: true, retentionDays: config.hostOffsiteDays } : { enabled: false, retentionDays: 0 },
  retentionDays: config.s3StorageUuid ? config.offsiteDays : config.localKeep,
});

/** Yeni zamanlama gövdesi (POST). PostgreSQL/MySQL'de Coolify veritabanı adını kendisi doldurur; Mongo hepsini yedekler. */
export function desiredScheduleBody(config, databaseUuid) {
  return {
    enabled: true,
    frequency: dailyCron(databaseUuid),
    dump_all: false,
    ...retentionFields(config),
  };
}

function retentionFields(config) {
  return {
    database_backup_retention_amount_locally: config.localKeep,
    database_backup_retention_days_locally: 0,
    database_backup_retention_max_storage_locally: 0,
    ...(config.s3StorageUuid
      ? {
          save_s3: true,
          disable_local_backup: false,
          s3_storage_uuid: config.s3StorageUuid,
          s3_storage_uuids: [config.s3StorageUuid],
          database_backup_retention_amount_s3: 0,
          database_backup_retention_days_s3: config.offsiteDays,
          database_backup_retention_max_storage_s3: 0,
        }
      : {}),
  };
}

const num = (value) => (value === null || value === undefined || value === "" ? 0 : Number(value));
const same = (a, b) => num(a) === num(b);

/**
 * Mevcut zamanlamayı politikaya göre karşılaştırır. Dönüş: yama gövdesi (boş = değişiklik yok).
 * Dump modu (dump_all) ve databases_to_backup bilerek değiştirilmez: eski yürütmelerin geri yüklenebilirliği buna bağlı.
 */
export function schedulePatch(schedule, config, databaseUuid) {
  const patch = {};
  if (schedule.enabled === false || schedule.enabled === 0) patch.enabled = true;
  if (!DAILY_CRON.test(String(schedule.frequency ?? ""))) patch.frequency = dailyCron(databaseUuid);
  const want = retentionFields(config);
  for (const [key, value] of Object.entries(want)) {
    if (key === "s3_storage_uuid" || key === "s3_storage_uuids" || key === "save_s3" || key === "disable_local_backup") continue;
    if (!same(schedule[key], value)) patch[key] = value;
  }
  if (config.s3StorageUuid) {
    const current = Array.isArray(schedule.s3_storage_uuids) ? schedule.s3_storage_uuids : schedule.s3_storage_uuid ? [schedule.s3_storage_uuid] : [];
    if (!schedule.save_s3 || current.length !== 1 || current[0] !== config.s3StorageUuid) {
      patch.save_s3 = true;
      patch.s3_storage_uuid = config.s3StorageUuid;
      patch.s3_storage_uuids = [config.s3StorageUuid];
    }
    if (schedule.disable_local_backup) patch.disable_local_backup = false;
  }
  return patch;
}

const FAILURE_MESSAGE = /storage upload failed|upload to s3 failed|s3 upload/i;
export const execStatus = (value) => {
  const status = String(value ?? "").toLowerCase();
  return status === "success" || status === "failed" || status === "running" ? status : status === "" ? "unknown" : status.slice(0, 20);
};

/**
 * Yürütmeleri (en yeni önce) müşteri görünümüne çevirir. Yerel saklama: en yeni `localKeep` başarılı yürütme.
 * Dış kopya: dış depo açıkken, `offsiteSince`'ten sonra yapılmış ve yükleme uyarısı taşımayan başarılı yürütme.
 */
export function classifyExecutions(executions, { config, offsiteSince = null }) {
  const since = offsiteSince ? new Date(offsiteSince).getTime() : null;
  let successRank = 0;
  return executions.map((raw) => {
    const status = execStatus(raw.status);
    const created = raw.created_at ?? raw.createdAt ?? null;
    const createdMs = created ? new Date(created).getTime() : NaN;
    const onServer = status === "success" && successRank++ < config.localKeep;
    const uploadWarning = typeof raw.message === "string" && FAILURE_MESSAGE.test(raw.message);
    const offsite = Boolean(config.s3StorageUuid) && status === "success" && since !== null && createdMs >= since && !uploadWarning;
    return {
      id: String(raw.uuid),
      status,
      createdAt: created,
      sizeBytes: Number.isFinite(Number(raw.size)) && raw.size !== null && raw.size !== "" ? Number(raw.size) : null,
      onServer,
      offsite,
      offsiteFailed: status === "success" && Boolean(config.s3StorageUuid) && uploadWarning,
      restorable: status === "success" && (onServer || offsite),
      kind: "scheduled",
      filename: typeof raw.filename === "string" ? raw.filename : null,
    };
  });
}

/** Panelin üst bandı: ok | pending | stale | failing | not_configured. */
export function backupHealth(items, { scheduleExists, now = Date.now(), config, databaseCreatedAt = null }) {
  const lastSuccess = items.find((item) => item.status === "success") ?? null;
  const latestFinished = items.find((item) => item.status === "success" || item.status === "failed") ?? null;
  const base = { lastSuccessAt: lastSuccess?.createdAt ?? null, lastSuccessSizeBytes: lastSuccess?.sizeBytes ?? null };
  if (!scheduleExists) return { ...base, state: "not_configured", lastFailureAt: null };
  const lastFailureAt = latestFinished?.status === "failed" ? latestFinished.createdAt : null;
  if (latestFinished?.status === "failed") return { ...base, state: "failing", lastFailureAt };
  if (!lastSuccess) {
    const age = databaseCreatedAt ? now - new Date(databaseCreatedAt).getTime() : 0;
    return { ...base, state: age > config.staleHours * 3_600_000 ? "stale" : "pending", lastFailureAt: null };
  }
  const stale = now - new Date(lastSuccess.createdAt).getTime() > config.staleHours * 3_600_000;
  return { ...base, state: stale ? "stale" : "ok", lastFailureAt: null };
}

/** Yürütme `filename` değerinin bu veritabanının yedek dizininde olduğunu doğrular (yol istemciden asla gelmez). */
export function backupPathFor(filename, databaseUuid) {
  const path = String(filename ?? "");
  if (!path.startsWith("/") || path.includes("..") || path.includes("\0") || /[\r\n]/.test(path)) return null;
  const parts = path.split("/");
  const file = parts.at(-1);
  const folder = parts.at(-2) ?? "";
  if (!folder.endsWith(`-${databaseUuid}`)) return null;
  if (!/^(?:pg|mysql|mariadb|mongo)-dump(?:-all)?-[A-Za-z0-9_.-]+\.(?:dmp|gz)$/.test(file)) return null;
  return path;
}

/** pg_dumpall / mysqldump --all-databases yedekleri (`-dump-all-`) içe aktarmada dump_all ister. */
export const isDumpAll = (path) => /-dump-all-\d+-/.test(String(path).split("/").at(-1));

import crypto from "crypto";
import { readManagedDatabaseLogs } from "./database-logs.js";
import mongodb from "mongodb";

const { EJSON, MongoClient } = mongodb;
import { encrypt, decrypt } from "../config/crypto.js";
import redisClient from "../config/redis.js";
import { withUser } from "./db-context.js";
import { findService } from "./services.js";
import * as coolify from "./coolify.js";
import {
  adminerConnectionFromCoolify,
  DATABASE_SESSION_TOOLS,
  managedAdminAccessProblem,
  managedDatabaseRemovalAllowed,
  managedDatabaseProviderStatus,
  managedDatabaseUri,
  MANAGED_ENGINES,
  redisConnectionFromCoolify,
} from "./managed-database.js";
import {
  issueDatabaseAdminTicket,
  issueMongoAdminTicket,
  issuePhpMyAdminTicket,
  issueRedisAdminTicket,
} from "./database-admin-session.js";
import {
  deploymentResourceShare,
  serviceResourcePoolMutationsBlocked,
} from "./deployment-resources.js";

// Redis'i canlıda sorun çıkarsa yeniden dağıtım yapmadan kapatmak için tek anahtar.
const enabledEngines = () => new Set(Object.keys(MANAGED_ENGINES).filter(
));
const SERVICE_MUTATION_LOCK_TTL_SECONDS = 20 * 60;
const serviceMutationKey = (serviceId) => `deploy:service-mutation:${serviceId}`;
const ACTIONS = {
  start: coolify.startManagedDatabase,
  stop: coolify.stopManagedDatabase,
  restart: coolify.restartManagedDatabase,
};

export const managedDatabaseQuota = () => {
  const fallback = process.env.INTERNAL_MODE === "true" ? 0 : 3;
  const configured = Number(process.env.MANAGED_DATABASE_QUOTA_PER_SERVICE ?? fallback);
  if (configured === 0) return null;
  return Number.isInteger(configured) && configured > 0 ? configured : 3;
};

export class ManagedDatabaseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ManagedDatabaseError";
    this.code = code;
  }
}

  const token = crypto.randomBytes(24).toString("base64url");
  let acquired;
  try {
    acquired = await redisClient.set(serviceMutationKey(serviceId), token, {
      NX: true,
      EX: SERVICE_MUTATION_LOCK_TTL_SECONDS,
    });
  } catch (error) {
    console.error("[database] hizmet kaynak kilidi alınamadı:", error);
    throw new ManagedDatabaseError(
      "RESOURCE_GUARD_UNAVAILABLE",
      "Kaynak güvenlik denetimi şu anda kullanılamıyor; lütfen tekrar deneyin",
    );
  }
  if (acquired !== "OK") {
    throw new ManagedDatabaseError(
      "SERVICE_BUSY",
      "Bu hizmette başka bir kaynak işlemi sürüyor; lütfen biraz sonra tekrar deneyin",
    );
  }
  return token;
}

  await redisClient.eval(`
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end
    return 0
  `, {
    keys: [serviceMutationKey(serviceId)],
    arguments: [token],
  }).catch((error) => console.warn(`[database] hizmet kilidi bırakılamadı: ${error.message}`));
}

function normalizeName(input) {
  const value = String(input || "").trim().replace(/\s+/g, " ");
  if (!value || value.length > 48) {
    throw new ManagedDatabaseError(
      "DATABASE_NAME_INVALID",
      "Veritabanı adı 1–48 karakter arasında olmalı",
    );
  }
  return value;
}

function databaseNameFor(name) {
  const normalized = name
    .toLocaleLowerCase("en-US")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  const safe = /^[a-z]/.test(normalized) ? normalized : `db_${normalized || "app"}`;
  return safe.slice(0, 48);
}

function publicRow(row) {
  return {
    id: row.id,
    service_id: row.service_id,
    name: row.name,
    engine: row.engine,
    database_name: row.database_name,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.service_label !== undefined ? {
      service_label: row.service_label,
      service_status: row.service_status,
    } : {}),
  };
}

async function resolveCreatedDatabaseUuid(created, providerName) {
  if (created?.uuid) return created.uuid;
  // Coolify'ın güncel API belgesi create yanıtını boş tanımlıyor. Kaynak adı
  // rezervasyon UUID'sinden üretildiği için bütün takım listesinden güvenle
  // geri bulabiliriz.
  const result = await coolify.listManagedDatabaseResources();
  const rows = Array.isArray(result) ? result : result?.databases || result?.data || [];
  return rows.find((row) => row?.name === providerName)?.uuid || null;
}

async function ensureProject(userId, service) {
  if (service.coolify_project_uuid) {
    return { projectUuid: service.coolify_project_uuid, serverUuid: coolify.serviceServerUuid(service) };
  }
  const serverUuid = coolify.pickServer();
  const project = await coolify.createProject(
    `deployvera-${service.id.slice(0, 8)}`,
    `DeployVera hizmeti ${service.id}`,
  );
  if (!project?.uuid) {
    throw new ManagedDatabaseError("DATABASE_PROVIDER_ERROR", "Veritabanı projesi oluşturulamadı");
  }
  await withUser(userId, (tx) => tx`
    UPDATE services SET coolify_project_uuid = ${project.uuid}, coolify_server_uuid = ${serverUuid}, updated_at = NOW()
    WHERE id = ${service.id}
  `);
  return { projectUuid: project.uuid, serverUuid };
}

export async function findOwn(userId, id) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT md.*, s.status AS service_status, EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS service_payment_overdue, s.resource_pool_state, s.disk_pool_state
    FROM managed_databases md
    JOIN services s ON s.id = md.service_id
    WHERE md.id = ${id}
  `);
  if (!rows[0]) {
    throw new ManagedDatabaseError("DATABASE_NOT_FOUND", "Veritabanı bulunamadı");
  }
  return rows[0];
}

async function syncRows(userId, rows) {
  return Promise.all(rows.map(async (row) => {
    try {
      if (next === row.status) return row;
      const updated = await setStatus(userId, row.id, next);
      return { ...row, ...updated };
    } catch (error) {
      console.warn(`[database] durum okunamadı (${row.id}): ${error.message}`);
      return row;
    }
  }));
}

async function setStatus(userId, id, status) {
  const rows = await withUser(userId, (tx) => tx`
    UPDATE managed_databases SET status = ${status}, updated_at = NOW()
    WHERE id = ${id}
    RETURNING *
  `);
  return rows[0];
}

export async function listManagedDatabases(userId, serviceId) {
  const service = await findService(userId, serviceId);
  if (!service) throw new ManagedDatabaseError("SERVICE_NOT_FOUND", "Hizmet bulunamadı");

  const rows = await withUser(userId, (tx) => tx`
           created_at, updated_at
    FROM managed_databases
    WHERE service_id = ${serviceId}
    ORDER BY created_at DESC
  `);

  const synced = await syncRows(userId, rows);

  return {
    databases: synced.map(publicRow),
    quota: { used: rows.length, limit: managedDatabaseQuota() },
  };
}

/** Ayrı Veritabanları ekranı için kullanıcının bütün kaynakları. */
export async function listAllManagedDatabases(userId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT md.*, s.label AS service_label, s.status AS service_status
    FROM managed_databases md
    JOIN services s ON s.id = md.service_id
    ORDER BY md.created_at DESC
  `);
  const synced = await syncRows(userId, rows);
  return { databases: synced.map(publicRow), quotaPerService: managedDatabaseQuota() };
}

export async function createManagedDatabase(userId, serviceId, input = {}) {
  let service = await findService(userId, serviceId);
  if (!service) throw new ManagedDatabaseError("SERVICE_NOT_FOUND", "Hizmet bulunamadı");
  if (service.plan_kind !== "CONTAINER") {
    throw new ManagedDatabaseError("DATABASE_PLAN_UNSUPPORTED", "Bu hizmet veritabanı desteklemiyor");
  }
  if ((service.status !== "ACTIVE" || service.payment_overdue)) {
    throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
  if (serviceResourcePoolMutationsBlocked(service)) {
    throw new ManagedDatabaseError(
      "RESOURCE_POOL_MAINTENANCE",
      "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
    );
  }

  const serviceLockToken = await acquireServiceMutationLock(serviceId);
  try {
    // İlk okuma ile dağıtık kilit arasındaki yarışta havuz ATTACHING/ERROR
    // olmuş olabilir; dış sağlayıcı çağrısından önce tekrar doğrula.
    service = await findService(userId, serviceId);
    if (!service || service.status !== "ACTIVE" || service.payment_overdue || serviceResourcePoolMutationsBlocked(service)) {
      throw new ManagedDatabaseError(
        "RESOURCE_POOL_MAINTENANCE",
        "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
      );
    }

    const engine = String(input.engine || "").toUpperCase();
    if (!enabledEngines().has(engine)) {
      throw new ManagedDatabaseError(
        "DATABASE_ENGINE_INVALID",
        "Yalnız PostgreSQL, MySQL, MongoDB ve Redis destekleniyor",
      );
    }
    const name = normalizeName(input.name);
    const databaseName = databaseNameFor(name);
    // Redis'te kullanıcı adı yoktur: ACL'in varsayılan kullanıcısı kullanılır.
    const username = engine === "REDIS" ? "default" : "deployvera";
    const password = crypto.randomBytes(30).toString("base64url");
    const rootPassword = engine === "MYSQL" ? crypto.randomBytes(48).toString("base64url") : undefined;
    const encryptedPassword = encrypt(password, "managed_databases.password");

    }

    let created;
    try {
      const { projectUuid, serverUuid } = await ensureProject(userId, service);
      const providerName = `db-${reservation.id.slice(0, 8)}-${databaseName}`.slice(0, 63);
      // ACTIVE parent cgroup toplam CPU/RAM'i kestiği için yeni DB boş hizmet
      // kapasitesine kadar burst edebilir. Pool aktif değilse mevcut dar DB
      // varsayılanları korunur; yarım cgroup kurulumuna güvenilmez.
      const poolAllocation = deploymentResourceShare(service, 1);
      created = await coolify.createManagedDatabase({
        projectUuid,
        serverUuid,
        name: providerName,
        databaseName,
        username,
        password,
        rootPassword,
        engine,
        ...(poolAllocation.resourcePool ? poolAllocation : {}),
      });
      const providerUuid = await resolveCreatedDatabaseUuid(created, providerName);
      if (!providerUuid) {
        throw new ManagedDatabaseError("DATABASE_PROVIDER_ERROR", "Veritabanı kimliği alınamadı");
      }
      created = { ...(created || {}), uuid: providerUuid };
      await coolify.updateManagedDatabaseCredentials(providerUuid, {
        databaseName,
        username,
        password,
        rootPassword,
        engine,
      });
      await coolify.startManagedDatabase(providerUuid);
      // Yedek her yeni veritabanında varsayılan olarak açıktır. Hata oluşturmayı bozmaz: uzlaştırıcı turu düzeltir.
      const backup = await ensureDatabaseBackup({ coolify_uuid: providerUuid, engine, status: "PROVISIONING" }, backupDeps())
        .catch((error) => { console.warn(`[database] varsayılan yedek zamanlaması kurulamadı (${reservation.id}): ${error.message}`); return null; });
      const rows = await withUser(userId, (tx) => tx`
        UPDATE managed_databases
        SET coolify_uuid = ${providerUuid}, status = ${"PROVISIONING"}, updated_at = NOW(),
            backup_offsite_since = CASE WHEN ${Boolean(backup?.offsiteActive)} THEN NOW() ELSE NULL END
        WHERE id = ${reservation.id}
        RETURNING *
      `);
      return publicRow(rows[0]);
    } catch (error) {
      if (created?.uuid) await coolify.deleteManagedDatabase(created.uuid).catch(() => {});
      await withUser(userId, (tx) => tx`
        DELETE FROM managed_databases WHERE id = ${reservation.id}
      `).catch(() => {});
      throw error;
    }
  } finally {
    await releaseServiceMutationLock(serviceId, serviceLockToken);
  }
}

/** Salt-okunur MongoDB gezgini: kullanıcının kendi yönetilen veritabanında
 * koleksiyon ve en fazla 50 belgeyi gösterir. Bağlantı URI'si asla yanıtta
 * dönmez; sorgu doğrudan DeployVera sunucusundan iç ağ üzerinden yapılır. */
export async function browseManagedMongoDatabase(userId, id, collectionName = null) {
  const row = await findOwn(userId, id);
  if (row.engine !== "MONGODB") {
    throw new ManagedDatabaseError("DATABASE_EXPLORER_UNSUPPORTED", "Gezgin yalnız MongoDB için kullanılabilir");
  }
  if ((row.service_status !== "ACTIVE" || row.service_payment_overdue) || row.status !== "RUNNING") {
    throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Veritabanı henüz hazır değil");
  }

  const { uri } = await managedDatabaseConnection(userId, id);
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 5_000,
    connectTimeoutMS: 5_000,
    maxPoolSize: 1,
  });
  try {
    await client.connect();
    const database = client.db(row.database_name);
    const collections = await database.listCollections({}, { nameOnly: true }).toArray();
    const names = collections.map((entry) => entry.name).filter((name) => typeof name === "string").sort();
    const selected = collectionName == null ? null : String(collectionName);
    if (selected != null && !names.includes(selected)) {
      throw new ManagedDatabaseError("DATABASE_COLLECTION_NOT_FOUND", "Koleksiyon bulunamadı");
    }
    const documents = selected
      ? await database.collection(selected).find({}, { limit: 50 }).sort({ _id: -1 }).toArray()
      : [];
    return {
      collections: names,
      collection: selected,
      documents: documents.map((document) => EJSON.stringify(document, { relaxed: true })),
      limit: 50,
    };
  } catch (error) {
    if (error instanceof ManagedDatabaseError) throw error;
    console.warn(`[mongo-explorer] bağlantı kurulamadı (${row.id}): ${error.message}`);
    throw new ManagedDatabaseError("DATABASE_EXPLORER_UNAVAILABLE", "MongoDB gezgini şu anda veritabanına bağlanamadı");
  } finally {
    await client.close().catch(() => {});
  }
}

export async function managedDatabaseConnection(userId, id) {
  const row = await findOwn(userId, id);
  if ((row.service_status !== "ACTIVE" || row.service_payment_overdue)) {
    throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
    throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Veritabanı henüz hazırlanıyor");
  }

  const providedUri = provider?.internal_db_url || provider?.internalDbUrl || provider?.internal_url;
  try {
    return managedDatabaseUri({
      row,
      providedUri,
      password: () => decrypt(row.password_encrypted, "managed_databases.password"),
    });
  } catch (error) {
    console.warn(`[managed-database] bağlantı adresi hazırlanamadı (${row.id}): ${error.message}`);
    throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Bağlantı bilgisi hazırlanamadı");
  }
}

/** Yönetilen MongoDB'yi bağlantı sırrını tarayıcıya vermeden Mongo Express'te açar. */
export async function managedMongoTarget(userId, id) {
  const row = await findOwn(userId, id);
  if ((row.service_status !== "ACTIVE" || row.service_payment_overdue)) throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  if (row.engine !== "MONGODB") throw new ManagedDatabaseError("DATABASE_ADMIN_UNSUPPORTED", "Bu yönetim ekranı yalnız MongoDB için kullanılabilir");
  if (!row.coolify_uuid || row.status !== "RUNNING") throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Veritabanı henüz hazır değil");
  const password = decrypt(row.password_encrypted, "managed_databases.password");
  if (!password) throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Bağlantı bilgisi hazırlanamadı");
  return { host: row.coolify_uuid, port: 27017, databaseName: row.database_name, username: row.username, password };
}

export async function issueManagedMongoSession(userId, id) {
  return issueMongoAdminTicket(await managedMongoTarget(userId, id));
}

/** Sahiplik (RLS) + etkin hizmet + motor/araç uyumu + çalışıyor kapısı. */
async function findOwnForAdminTool(userId, id, engines) {
  const row = await findOwn(userId, id);
  const problem = managedAdminAccessProblem(row, engines);
  if (problem) throw new ManagedDatabaseError(problem.code, problem.message);
  return row;
}

/**
 * Yönetilen PostgreSQL/MySQL'i bağlantı sırrını tarayıcıya vermeden Adminer'da
 * ya da (yalnız MySQL) phpMyAdmin'de açar. `tool` çağıran tarafından allowlist
 * ile doğrulanmış olmalıdır (bkz. databaseSessionTool).
 */
export async function issueManagedDatabaseSession(userId, id, tool = "adminer") {
  const engines = DATABASE_SESSION_TOOLS[tool];
  if (!engines) throw new ManagedDatabaseError("DATABASE_ADMIN_TOOL_INVALID", "Geçersiz yönetim aracı");
  const row = await findOwnForAdminTool(userId, id, engines);

  const provider = await coolify.getManagedDatabase(row.coolify_uuid);
  const parsed = adminerConnectionFromCoolify(provider);
  const target = parsed || {
    engine: row.engine === "MYSQL" ? "mysql" : "pgsql",
    host: row.coolify_uuid,
    port: row.engine === "MYSQL" ? 3306 : 5432,
    databaseName: row.database_name,
    username: row.username,
    password: decrypt(row.password_encrypted, "managed_databases.password"),
  };
  return tool === "phpmyadmin" ? issuePhpMyAdminTicket(target) : issueDatabaseAdminTicket(target);
}

/** Yönetilen Redis'i Redis Commander'da açmak için tek bağlantılık hedef. */
export async function managedRedisTarget(userId, id) {
  const row = await findOwnForAdminTool(userId, id, ["REDIS"]);
  const provider = await coolify.getManagedDatabase(row.coolify_uuid);
  const parsed = redisConnectionFromCoolify(provider);
  if (parsed) return parsed;
  const password = decrypt(row.password_encrypted, "managed_databases.password");
  if (!password) throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Bağlantı bilgisi hazırlanamadı");
  return { host: row.coolify_uuid, port: MANAGED_ENGINES.REDIS.port, username: "default", password, db: 0 };
}

/** Gateway bir hesabın eş zamanlı oturumlarını sınırlar; kimliği yalnız özet olarak görür. */
const redisSessionOwner = (userId) => crypto.createHash("sha256").update(`redis-admin:${userId}`).digest("hex").slice(0, 32);

export async function issueManagedRedisSession(userId, id) {
  return issueRedisAdminTicket({ ...(await managedRedisTarget(userId, id)), owner: redisSessionOwner(userId) });
}

export async function controlManagedDatabase(userId, id, action) {
  const row = await findOwn(userId, id);
  if (action !== "stop" && (row.service_status !== "ACTIVE" || row.service_payment_overdue)) {
    throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
  if (action !== "stop" && serviceResourcePoolMutationsBlocked(row)) {
    throw new ManagedDatabaseError(
      "RESOURCE_POOL_MAINTENANCE",
      "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
    );
  }
    // Panel hazırlanan veritabanında başlat/yeniden başlat düğmelerini kapatır; ilk kurulum bozulmasın.
    throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Veritabanı henüz hazırlanıyor");
  }
  if (action === "stop") {
    return publicRow(await setStatus(userId, row.id, "STOPPED"));
  }

  const serviceLockToken = await acquireServiceMutationLock(row.service_id);
  try {
    const current = await findOwn(userId, id);
    if (current.service_status !== "ACTIVE" || current.service_payment_overdue) {
      throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
    }
    if (serviceResourcePoolMutationsBlocked(current)) {
      throw new ManagedDatabaseError(
        "RESOURCE_POOL_MAINTENANCE",
        "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
      );
    }
    return publicRow(await setStatus(userId, current.id, "PROVISIONING"));
  } finally {
    await releaseServiceMutationLock(row.service_id, serviceLockToken);
  }
}

export async function removeManagedDatabase(userId, id, { forServiceDeletion = false } = {}) {
  const row = await findOwn(userId, id);
  if (serviceResourcePoolMutationsBlocked(row)) {
    throw new ManagedDatabaseError(
      "RESOURCE_POOL_MAINTENANCE",
      "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
    );
  }
  const serviceLockToken = await acquireServiceMutationLock(row.service_id);
  try {
    const current = await findOwn(userId, id);
    if (!managedDatabaseRemovalAllowed(current, { forServiceDeletion })) {
      throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
    }
    if (serviceResourcePoolMutationsBlocked(current)) {
      throw new ManagedDatabaseError(
        "RESOURCE_POOL_MAINTENANCE",
        "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
      );
    }
      try {
        await coolify.deleteManagedDatabase(current.coolify_uuid);
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
    }
    await withUser(userId, (tx) => tx`DELETE FROM managed_databases WHERE id = ${id}`);
  } finally {
    await releaseServiceMutationLock(row.service_id, serviceLockToken);
  }
}

export async function removeAllManagedDatabasesForService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT id FROM managed_databases WHERE service_id = ${serviceId}
  `);
  for (const row of rows) await removeManagedDatabase(userId, row.id, { forServiceDeletion: true });
}

export async function stopAllManagedDatabasesForService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT id, status FROM managed_databases WHERE service_id = ${serviceId}
  `);
  const targets = rows.filter((row) => row.status !== "STOPPED");
  const results = await Promise.allSettled(
    targets.map((row) => controlManagedDatabase(userId, row.id, "stop")),
  );
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      console.warn(`[database] durdurulamadı (${targets[index].id}): ${result.reason?.message}`);
    }
  });
  return results;
}

export async function managedDatabaseLogs(userId, id, lines) {
  try {
  } catch (error) {
    if (["DATABASE_NOT_FOUND", "DATABASE_CONNECTION_PENDING"].includes(error.code)) {
      throw new ManagedDatabaseError(error.code, error.message);
    }
    console.warn(`[database] log unavailable (${id})`);
    throw new ManagedDatabaseError("DATABASE_BACKEND_UNAVAILABLE", "Database logs unavailable");
  }
}

// ── Yedekler (Coolify yerel zamanlanmış yedekleri; her veritabanında varsayılan açık) ──
import {
  readDatabaseBackups, enableDatabaseBackup, runDatabaseBackupNow, requestDatabaseRestore, ensureDatabaseBackup,
  restoreFromScheduledBackup, readRestoreStatus,
} from "./database-backups.js";
import { reconcileDatabaseBackups } from "./database-backup-reconciler.js";
import { createTicket } from "./tickets.js";

const BACKUP_CODES = ["DATABASE_NOT_FOUND", "DATABASE_CONNECTION_PENDING", "BACKUP_ENGINE_UNSUPPORTED",
  "BACKUP_FREQUENCY_INVALID", "BACKUP_ALREADY_ENABLED", "BACKUP_ID_INVALID", "BACKUP_NOT_FOUND", "RESTORE_NOT_FOUND", "BACKUP_NOT_RESTORABLE",
  "RESTORE_CONFIRMATION_REQUIRED", "RESTORE_IN_PROGRESS", "RESTORE_ID_INVALID", "DATABASE_NOT_RUNNING", "BACKUP_ALREADY_RUNNING",

    if (BACKUP_CODES.includes(error.code)) throw new ManagedDatabaseError(error.code, error.message);
    console.warn(`[database] backup unavailable (${id}): ${error.message}`);
    throw new ManagedDatabaseError("DATABASE_BACKEND_UNAVAILABLE", "Database backups unavailable");
  }
}

const restoreLock = {
  async acquire(key) {
    const token = crypto.randomBytes(18).toString("base64url");
    try { return (await redisClient.set(key, token, { NX: true, EX: 30 * 60 })) === "OK" ? token : null; }
    catch { return token; } // Redis yoksa Coolify'ın kendi içe aktarma kilidi (409) yine korur.
  },
  async release(key, token) {
    await redisClient.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0", { keys: [key], arguments: [token] }).catch(() => {});
  },
};
// Başlayan geri yüklemenin sahibi; durum okuma yalnız bu kayıtla yapılır (Redis yoksa durum 404 döner).
const restoreRecordKey = (restoreId) => `db-restore-record:${restoreId}`;
const restoreRecords = {
  async record(restoreId, value) {
    try { await redisClient.set(restoreRecordKey(restoreId), JSON.stringify(value), { EX: 7 * 24 * 3600 }); } catch { /* durum görünmez, geri yükleme sürer */ }
  },
  async lookup(restoreId) {
    try { const raw = await redisClient.get(restoreRecordKey(restoreId)); return raw ? JSON.parse(raw) : null; } catch { return null; }
  },
};
const backupDeps = () => ({
  recordRestore: restoreRecords.record,
  lookupRestore: restoreRecords.lookup,
  findOwn,
  listBackups: coolify.listDatabaseBackups,
  listExecutions: coolify.listDatabaseBackupExecutions,
  createBackup: coolify.createDatabaseBackup,
  updateBackup: coolify.updateDatabaseBackup,
  startImport: coolify.startDatabaseImport,
  getImport: coolify.getDatabaseImport,
  lock: restoreLock,
});

}));

/** Periyodik uzlaştırma turu (API içi): eksik/sapmış zamanlamaları düzeltir, sorunları `alert` ile bildirir. */
export async function reconcileManagedDatabaseBackups({ alert } = {}) {
  const { default: sql } = await import("../config/db.js");
    apply: true,
  });
}

// ── İsteğe bağlı indirme / geri yükleme (yalnız PostgreSQL) ──
import { streamPostgresDump, restorePostgresFromStream } from "./database-dump.js";

const DUMP_CODES = new Set(["DUMP_ENGINE_UNSUPPORTED", "DUMP_CONNECTION_INVALID", "DUMP_TIMEOUT", "DUMP_TOO_LARGE", "DUMP_FAILED",
  "RESTORE_TIMEOUT", "RESTORE_TOO_LARGE", "RESTORE_FAILED", "RESTORE_EMPTY", "RESTORE_CONFIRMATION_REQUIRED"]);

async function postgresTarget(userId, id) {
  const row = await findOwn(userId, id);
  if (!row) throw new ManagedDatabaseError("DATABASE_NOT_FOUND", "Veritabanı bulunamadı");
  if (row.engine !== "POSTGRESQL") throw new ManagedDatabaseError("DUMP_ENGINE_UNSUPPORTED", "Yalnız PostgreSQL için kullanılabilir");
  const { uri } = await managedDatabaseConnection(userId, id);
  return { row, uri };
}

function dumpError(error, id) {
  if (error instanceof ManagedDatabaseError) return error;
  if (DUMP_CODES.has(error.code)) return new ManagedDatabaseError(error.code, error.message);
  console.warn(`[database] dump/restore unavailable (${id}): ${error.message}`);
  return new ManagedDatabaseError("DATABASE_BACKEND_UNAVAILABLE", "Database operation unavailable");
}

export async function dumpManagedDatabase(userId, id, res) {
  try { const { uri } = await postgresTarget(userId, id); return await streamPostgresDump(uri, res); }
  catch (error) { throw dumpError(error, id); }
}

export async function restoreManagedDatabase(userId, id, input, confirmation) {
  try {
    const { row, uri } = await postgresTarget(userId, id);
    if (!confirmation || ![row.name, row.database_name].filter(Boolean).includes(String(confirmation))) {
      throw new ManagedDatabaseError("RESTORE_CONFIRMATION_REQUIRED", "Type the database name to confirm");
    }
    return await restorePostgresFromStream(uri, input);
  } catch (error) { throw dumpError(error, id); }
}

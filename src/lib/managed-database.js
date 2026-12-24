import { internalEndpoint } from "./service-network.js";

/**
 * Yönetilen veritabanı motorları tek yerde: iç ağ portu, bağlantı değişkeni ve
 * sağlayıcının döndürebileceği adres şemaları. Motor eklemek bu tabloyu ve
 * Coolify yük üreticisini (coolify.js) genişletmek demektir.
 */
export const MANAGED_ENGINES = Object.freeze({
  POSTGRESQL: { port: 5432, variable: "DATABASE_URL", providerProtocols: ["postgres:", "postgresql:"] },
  MONGODB: { port: 27017, variable: "DATABASE_URL", providerProtocols: ["mongodb:"] },
  MYSQL: { port: 3306, variable: "DATABASE_URL", providerProtocols: ["mysql:"] },
  // Redis'te kullanıcı adı yoktur; kimlik doğrulama ACL'in "default" kullanıcısıyla yalnız parolayla yapılır.
  REDIS: { port: 6379, variable: "REDIS_URL", providerProtocols: ["redis:"] },
  // Yalnız kendi motorumuzda (runtime = ENGINE); protokol ve adres şeması Redis ile aynıdır.
  VALKEY: { port: 6379, variable: "REDIS_URL", providerProtocols: ["redis:"] },
});

/** Veritabanının ağdaki adı: Coolify kaynağında `dv-<uuid>`, motorda iş yükü kimliğinin kendisi (o da `dv-` ile başlar). */
export const managedDatabaseEndpoint = (row) => internalEndpoint(
  row.runtime === "ENGINE" ? row.engine_workload_id.slice(3) : row.coolify_uuid,
  (MANAGED_ENGINES[row.engine] ?? MANAGED_ENGINES.POSTGRESQL).port,
);

const MAX_PROVIDER_URI_LENGTH = 2_000;
const REDIS_DEFAULT_USER = "default";
const REDIS_DATABASE_INDEX = "0";

/**
 * Müşteriye gösterilen bağlantı adresi. Önce sağlayıcının verdiği adres, yalnız
 * beklenen şemada ve kimlik bilgisi taşıyorsa, iç ağ adresine çevrilerek
 * kullanılır; aksi halde bizim ürettiğimiz kimlik bilgisiyle kurulur.
 * `password` metin ya da (yalnız gerekirse çağrılan) fonksiyon olabilir.
 */
export function managedDatabaseUri({ row, password, providedUri }) {
  const meta = MANAGED_ENGINES[row.engine];
  if (!meta) throw new Error("Unsupported managed database engine");
  const endpoint = managedDatabaseEndpoint(row);
  if (!endpoint) throw new Error("Managed database endpoint is not available");
  const redis = meta.variable === "REDIS_URL";

  if (typeof providedUri === "string" && providedUri.length <= MAX_PROVIDER_URI_LENGTH && !/[\r\n]/.test(providedUri)) {
    try {
      const parsed = new URL(providedUri);
      const credentials = redis ? Boolean(parsed.password) : Boolean(parsed.username && parsed.password);
      if (meta.providerProtocols.includes(parsed.protocol) && credentials) {
        if (row.engine === "POSTGRESQL") parsed.protocol = "postgresql:";
        parsed.hostname = endpoint.host;
        parsed.port = String(meta.port);
        parsed.pathname = redis ? `/${REDIS_DATABASE_INDEX}` : `/${encodeURIComponent(row.database_name)}`;
        return { uri: parsed.toString(), variable: meta.variable };
      }
    } catch {
      // Eski Coolify sürümünde alan bozuk/eksikse aşağıdaki güvenli iç ağ
      // adresini, bizim ürettiğimiz kimlik bilgilerinden kur.
    }
  }

  const secret = typeof password === "function" ? password() : password;
  const user = redis ? REDIS_DEFAULT_USER : row.username;
  if (!secret || !user || (!redis && !row.database_name)) {
    throw new Error("Managed database credentials are not available");
  }
  const auth = `${encodeURIComponent(user)}:${encodeURIComponent(secret)}`;
  const hostPort = `${endpoint.host}:${meta.port}`;
  const databaseName = encodeURIComponent(row.database_name);
  const uri = {
    POSTGRESQL: `postgresql://${auth}@${hostPort}/${databaseName}`,
    MYSQL: `mysql://${auth}@${hostPort}/${databaseName}`,
    MONGODB: `mongodb://${auth}@${hostPort}/${databaseName}?authSource=admin`,
    REDIS: `redis://${auth}@${hostPort}/${REDIS_DATABASE_INDEX}`,
    VALKEY: `redis://${auth}@${hostPort}/${REDIS_DATABASE_INDEX}`,
  }[row.engine];
  return { uri, variable: meta.variable };
}

/**
 * `POST /managed-databases/:id/session` için seçilebilen tarayıcı araçları ve
 * her birinin açabileceği motorlar. Liste dışındaki her değer reddedilir;
 * alan hiç gönderilmezse eski davranış (Adminer) korunur.
 */
export const DATABASE_SESSION_TOOLS = Object.freeze({
  adminer: Object.freeze(["POSTGRESQL", "MYSQL"]),
  phpmyadmin: Object.freeze(["MYSQL"]),
});

export function databaseSessionTool(value) {
  if (value === undefined || value === null || value === "") return "adminer";
  return typeof value === "string" && Object.hasOwn(DATABASE_SESSION_TOOLS, value) ? value : null;
}

/**
 * Tarayıcıdan yönetim bileti üretmeden önceki ortak kapı: hizmet etkin ve
 * ödemesi gecikmemiş, motor bu araçla uyumlu, veritabanı çalışıyor olmalı.
 * Sahiplik bu fonksiyondan ÖNCE RLS'li `findOwn` ile doğrulanır.
 */
export function managedAdminAccessProblem(row, engines) {
  if (row?.service_status !== "ACTIVE" || row?.service_payment_overdue) {
    return { code: "SERVICE_INACTIVE", message: "Hizmet etkin değil" };
  }
  if (row.runtime === "ENGINE") {
    // Motordaki veritabanına yalnız bağlı uygulamalar ulaşır; yönetim araçları o ağda değildir.
    return { code: "DATABASE_RUNTIME_UNSUPPORTED", message: "Tarayıcı araçları yeni altyapıdaki veritabanında kullanılamıyor" };
  }
  if (!engines.includes(row.engine)) {
    return { code: "DATABASE_ADMIN_UNSUPPORTED", message: "Bu yönetim aracı bu veritabanı türü için kullanılamaz" };
  }
  if (!row.coolify_uuid || row.status !== "RUNNING") {
    return { code: "DATABASE_CONNECTION_PENDING", message: "Veritabanı henüz hazır değil" };
  }
  return null;
}

/**
 * Coolify Redis yanıtından Redis Commander bağlantısını çıkarır. Yalnız
 * `standalone-redis` ve parola taşıyan `redis:` adresi kabul edilir; aksi
 * halde null döner ve çağıran bizim sakladığımız kimlik bilgisini kullanır.
 */
export function redisConnectionFromCoolify(database) {
  if (String(database?.database_type || "").toLowerCase() !== "standalone-redis") return null;
  const raw = String(database?.internal_db_url || "");
  if (!raw || raw.length > MAX_PROVIDER_URI_LENGTH || /[\r\n]/.test(raw)) return null;
  let internal;
  try { internal = new URL(raw); } catch { return null; }
  const port = Number(internal.port || MANAGED_ENGINES.REDIS.port);
  const password = decodeURIComponent(internal.password);
  if (internal.protocol !== "redis:" || !internal.hostname || !password || port !== MANAGED_ENGINES.REDIS.port) {
    return null;
  }
  return {
    host: internal.hostname,
    port,
    username: decodeURIComponent(internal.username) || REDIS_DEFAULT_USER,
    password,
    db: Number(REDIS_DATABASE_INDEX),
  };
}

/**
 * Coolify veritabanı yanıtından Adminer/phpMyAdmin'in ihtiyaç duyduğu SQL
 * bağlantısını çıkarır. Diğer motorlar için null döner (Redis için bkz.
 * redisConnectionFromCoolify).
 */
export function adminerConnectionFromCoolify(database) {
  const type = String(database?.database_type || "").toLowerCase();
  if (!["standalone-postgresql", "standalone-mysql"].includes(type)) {
    return null;
  }

  let internal;
  try {
    internal = new URL(String(database.internal_db_url || ""));
  } catch {
    throw new Error("Coolify PostgreSQL internal URL is invalid");
  }
  const mysql = type === "standalone-mysql";
  if (mysql ? internal.protocol !== "mysql:" : !["postgres:", "postgresql:"].includes(internal.protocol)) {
    throw new Error("Coolify database engine does not match its connection URL");
  }

  const host = internal.hostname;
  const port = Number(internal.port || 5432);
  const databaseName = decodeURIComponent(internal.pathname.replace(/^\/+/, ""));
  const username = decodeURIComponent(internal.username);
  const password = decodeURIComponent(internal.password);
  if (!host || !databaseName || !username || !password || port < 1 || port > 65535) {
    throw new Error("Coolify PostgreSQL connection fields are incomplete");
  }

  if (mysql && port !== 3306) throw new Error("Coolify MySQL connection has an invalid port");
  return { engine: mysql ? "mysql" : "pgsql", host, port, databaseName, username, password };
}

/** Coolify'ın geçici başlangıç durumunu kullanıcıya kalıcı hata diye göstermeme. */
export function managedDatabaseProviderStatus(value, createdAt = null, now = Date.now()) {
  const status = String(value || "").toLowerCase();
  const age = createdAt ? now - new Date(createdAt).getTime() : Number.POSITIVE_INFINITY;
  if (status.includes("unhealthy") && age < 3 * 60_000) return "PROVISIONING";
  if (status.includes("error") || status.includes("failed") || status.includes("unhealthy")) {
    return "FAILED";
  }
  if (status.includes("running") || status.includes("healthy")) return "RUNNING";
  if (status.includes("exited") || status.includes("stopped")) return "STOPPED";
  return "PROVISIONING";
}

/** A database may be removed while its service is paid up (ACTIVE) or, when the whole service's
 *  resources are being deleted, after the service was cancelled. The service delete route requires
 *  CANCELLED first, so it must not be blocked by the ACTIVE-only rule of a single-database delete. */
export function managedDatabaseRemovalAllowed(row, { forServiceDeletion = false } = {}) {
  if (forServiceDeletion) return row?.service_status === "CANCELLED";
  return row?.service_status === "ACTIVE" && !row?.service_payment_overdue;
}

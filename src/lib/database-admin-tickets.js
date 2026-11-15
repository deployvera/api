import crypto from "crypto";

/**
 * Tarayıcıdan veritabanı yönetimi (Adminer, phpMyAdmin, Mongo Express, Redis
 * Commander) için tek kullanımlık bilet üreticisi. Saf modül: Redis istemcisi
 * dışarıdan verilir ki bağlantı açmadan test edilebilsin.
 *
 * Her araç kendi Redis önekini kullanır; bir aracın bileti başka bir aracın
 * giriş noktasında asla çözülmez. Tüketici (launch.php, pma-launch.php,
 * Node gateway'leri) bileti GETDEL ile okur: aynı bilet ikinci kez çözülemez.
 * Dönüş değerine yalnız rastgele bilet girer; bağlantı sırrı HTTP yanıtına
 * hiçbir zaman eklenmez.
 */
export const TICKET_PREFIXES = Object.freeze({
  adminer: "dbadmin:ticket:",
  phpmyadmin: "pmaadmin:ticket:",
  mongo: "mongoadmin:ticket:",
  redis: "redisadmin:ticket:",
});

const SQL_ENGINES = new Set(["pgsql", "mysql"]);
const MAX_PORT = 65535;

const validPort = (value) => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= MAX_PORT;
const hasCredentials = (target) => Boolean(target?.host && validPort(target?.port) && target?.password);

/** Araç başına Redis'e yazılacak yük; geçersiz hedefte TypeError fırlatır. */
export function adminTicketPayload(kind, target) {
  if (kind === "adminer" || kind === "phpmyadmin") {
    const engine = kind === "phpmyadmin" ? "mysql" : target?.engine;
    if (!SQL_ENGINES.has(engine) || (kind === "phpmyadmin" && target?.engine !== "mysql")
      || !hasCredentials(target) || !target?.databaseName || !target?.username) {
      throw new TypeError("Geçersiz veritabanı yönetim hedefi");
    }
    return {
      engine,
      host: target.host,
      port: Number(target.port),
      database: target.databaseName,
      username: target.username,
      password: target.password,
    };
  }
  if (kind === "mongo") {
    if (!hasCredentials(target) || !target?.databaseName || !target?.username) {
      throw new TypeError("Geçersiz MongoDB yönetim hedefi");
    }
    return {
      host: target.host, port: Number(target.port), database: target.databaseName,
      username: target.username, password: target.password,
    };
  }
  if (kind === "redis") {
    const db = Number(target?.db ?? 0);
    if (!hasCredentials(target) || !Number.isInteger(db) || db < 0 || db > 15) {
      throw new TypeError("Geçersiz Redis yönetim hedefi");
    }
    const owner = typeof target.owner === "string" && /^[a-f0-9]{16,64}$/.test(target.owner) ? target.owner : undefined;
    return {
      host: target.host, port: Number(target.port), username: target.username || "default",
      password: target.password, db, ...(owner ? { owner } : {}),
    };
  }
  throw new TypeError("Bilinmeyen veritabanı yönetim aracı");
}

export function createAdminTicketIssuer(store, ttlSeconds) {
  const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 45;
  return async function issueAdminTicket(kind, target) {
    const payload = adminTicketPayload(kind, target);
    const ticket = crypto.randomBytes(32).toString("base64url");
    await store.set(`${TICKET_PREFIXES[kind]}${ticket}`, JSON.stringify(payload), { EX: ttl });
    return { ticket, expiresInSeconds: ttl };
  };
}

import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { encrypt, decrypt } from "../config/crypto.js";
import { findService } from "./services.js";

/**
 * Paylaşımlı Adminer üzerinden veritabanı yönetimi.
 *
 * Tasarım kararı ve gerekçesi db/031_database_connections.sql başında.
 * Özetle: bağlantı bilgisini SUNUCU ADRESİNİ kullanıcıdan almadan yalnızca
 * operatör kaydeder (SSRF/müşteriler arası sızma riskini önler); müşteri
 * yalnızca KENDİ kaydı için, kısa ömürlü, tek kullanımlık bir "bilet"
 * ister. Bileti Redis'te tutuyoruz — Adminer konteynerinin bu Redis'e aynı
 * kimlik bilgileriyle erişmesi (bkz. adminer/README.md) tek paylaşılan sır.
 */

const ENGINES = new Set(["pgsql", "mysql"]);

export class DatabaseConnectionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const withoutSecret = ({ password_encrypted, ...rest } = {}) => rest;

// ------------------------------------------------------------- admin ----

export async function adminCreateConnection({
  userId,
  serviceId = null,
  deploymentId = null,
  label = null,
  engine,
  host,
  port,
  databaseName,
  username,
  password,
}) {
  if (!ENGINES.has(engine)) {
    throw new DatabaseConnectionError("ENGINE_INVALID", "Motor pgsql ya da mysql olmalı");
  }
  if (!host || !port || !databaseName || !username || !password) {
    throw new DatabaseConnectionError("CONNECTION_FIELDS_REQUIRED", "Bağlantı bilgileri eksik");
  }

  const encrypted = encrypt(password, "database_connections.password");
  const [row] = await sql`
    SELECT * FROM admin_create_database_connection(
      ${userId}, ${serviceId}, ${deploymentId}, ${label}, ${engine},
      ${host}, ${Number(port)}, ${databaseName}, ${username}, ${encrypted}
    )
  `;
  return withoutSecret(row);
}

export async function adminDeleteConnection(id) {
  const [{ admin_delete_database_connection: ok }] = await sql`
    SELECT admin_delete_database_connection(${id})
  `;
  return ok;
}

export const adminListConnections = (serviceId) =>
  sql`SELECT * FROM admin_list_database_connections(${serviceId})`;

/** Bağlantı kaydederken hizmetin gerçek sahibini bulmak için. */
export async function adminGetServiceOwner(serviceId) {
  const [{ admin_get_service_owner: userId }] = await sql`
    SELECT admin_get_service_owner(${serviceId})
  `;
  return userId;
}

// -------------------------------------------------------------- kullanıcı ----

/** Kullanıcının "veritabanlarım" listesi — host/port/kullanıcı adı BİLEREK dönmüyor. */
  return withUser(userId, (tx) =>
    serviceId
      ? tx`
        SELECT id, service_id, deployment_id, label, engine, database_name, created_at
        FROM database_connections WHERE service_id = ${serviceId} ORDER BY created_at DESC
      `
      : tx`
        SELECT id, service_id, deployment_id, label, engine, database_name, created_at
        FROM database_connections ORDER BY created_at DESC
      `,
  );
}

async function findOwnConnection(userId, connectionId) {
  const rows = await withUser(
    userId,
    (tx) => tx`SELECT * FROM database_connections WHERE id = ${connectionId}`,
  );
  return rows[0];
}

/**
 * Adminer'a otomatik giriş bileti üretir.
 *
 * Sıra bilinçli:
 *   1) sahiplik RLS ile doğrulanır (findOwnConnection — başkasının kaydı
 *      için satır dönmez, DatabaseConnectionError CONNECTION_NOT_FOUND),
 *   2) bağlı bir hizmet varsa ACTIVE olmalı — askıya alınmış (ödeme
 *      gecikmesi) ya da deneme süresi dolmuş bir hizmette DB erişimi de
 *      kesiliyor; bu, deployments.js'teki assertServiceOperable ile AYNI
 *      kural, "hizmet durduruldu ama veritabanı hâlâ açık" tutarsızlığı
 *      olmasın diye,
 *   3) şifre YALNIZCA bu adımdan sonra, admin_get_database_connection_secret
 *      (SECURITY DEFINER) ile çözülüp Redis'e çok kısa ömürlü, tek
 *      kullanımlık bir anahtarla yazılır — HTTP yanıtında asla dönmez.
 */
export async function issueSession(userId, connectionId) {
  const connection = await findOwnConnection(userId, connectionId);
  if (!connection) {
    throw new DatabaseConnectionError("CONNECTION_NOT_FOUND", "Veritabanı bağlantısı bulunamadı");
  }

  if (connection.service_id) {
    const service = await findService(userId, connection.service_id);
    if (!service || service.status !== "ACTIVE") {
      throw new DatabaseConnectionError(
        service?.is_trial ? "TRIAL_PAYMENT_REQUIRED" : "SERVICE_SUSPENDED",
        service?.is_trial
          ? "Deneme süreniz sona erdi; devam etmek için ödeme yapmanız gerekiyor"
          : "Hizmet askıya alınmış; devam etmek için ödeme yapmanız gerekiyor",
      );
    }
  }

  const [secretRow] = await sql`
    SELECT * FROM admin_get_database_connection_secret(${connectionId})
  `;
  const password = decrypt(secretRow.password_encrypted, "database_connections.password");

    engine: connection.engine,
    host: connection.host,
    port: connection.port,
    username: connection.username,
    password,
  });
}

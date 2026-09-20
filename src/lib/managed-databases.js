import crypto from "crypto";
import { encrypt, decrypt } from "../config/crypto.js";
import { withUser } from "./db-context.js";
import { findService } from "./services.js";
import * as coolify from "./coolify.js";

const ACTIONS = {
  start: coolify.startManagedDatabase,
  stop: coolify.stopManagedDatabase,
  restart: coolify.restartManagedDatabase,
};

export const managedDatabaseQuota = () => {
  return Number.isInteger(configured) && configured > 0 ? configured : 3;
};

export class ManagedDatabaseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ManagedDatabaseError";
    this.code = code;
  }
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
  const project = await coolify.createProject(
    `deployvera-${service.id.slice(0, 8)}`,
    `DeployVera hizmeti ${service.id}`,
  );
  if (!project?.uuid) {
    throw new ManagedDatabaseError("DATABASE_PROVIDER_ERROR", "Veritabanı projesi oluşturulamadı");
  }
  await withUser(userId, (tx) => tx`
    WHERE id = ${service.id}
  `);
}

  const rows = await withUser(userId, (tx) => tx`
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

  try {
      // Aynı hizmette paralel iki istek ayrı ayrı kotayı geçemesin.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`managed-db:${serviceId}`}))`;
      const [{ count }] = await tx`
        SELECT count(*)::int AS count FROM managed_databases WHERE service_id = ${serviceId}
      `;
        throw new ManagedDatabaseError(
          "DATABASE_QUOTA_EXCEEDED",
        );
      }
      return tx`
        INSERT INTO managed_databases (
        ) VALUES (
        ) RETURNING *
      `;
    });
  } catch (error) {
    if (error?.code === "23505") {
      throw new ManagedDatabaseError("DATABASE_NAME_TAKEN", "Bu hizmette aynı adlı veritabanı var");
    }
    throw error;
  }

  } catch (error) {
    throw error;
  }
}

    throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
  }

    try {
    }
  }
}

  const row = await findOwn(userId, id);
  }
    throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Veritabanı henüz hazır değil");
  }

  const provider = await coolify.getManagedDatabase(row.coolify_uuid);
  const parsed = adminerConnectionFromCoolify(provider);
  const target = parsed || {
    host: row.coolify_uuid,
    databaseName: row.database_name,
    username: row.username,
    password: decrypt(row.password_encrypted, "managed_databases.password"),
  };
}

export async function controlManagedDatabase(userId, id, action) {
  const row = await findOwn(userId, id);
    throw new ManagedDatabaseError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
    throw new ManagedDatabaseError("DATABASE_CONNECTION_PENDING", "Veritabanı henüz hazırlanıyor");
  }
}

  const row = await findOwn(userId, id);
    }
  }
}

export async function removeAllManagedDatabasesForService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT id FROM managed_databases WHERE service_id = ${serviceId}
  `);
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

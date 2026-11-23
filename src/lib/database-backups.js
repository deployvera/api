
const fail = (code, message) => Object.assign(new Error(message), { code });

  const row = await findOwn(userId, id);
  if (!row || String(row.user_id) !== String(userId)) throw fail("DATABASE_NOT_FOUND", "Database not found");
  if (!row.coolify_uuid) throw fail("DATABASE_CONNECTION_PENDING", "Database is provisioning");
  return row;
}

export const publicSchedule = (b) => ({
  id: String(b.uuid),
  enabled: b.enabled !== false,
  frequency: b.frequency ?? null,
  retentionCount: b.database_backup_retention_amount_locally ?? null,
});
export const publicExecution = (e) => ({
  id: String(e.uuid),
  status: String(e.status ?? "unknown"),
  createdAt: e.created_at ?? null,
});

  for (const schedule of schedules.slice(0, 3)) {
  }
}

}

export function restoreRequestTicket(row, backupId, note) {
  const body = [
    `Yedekten geri yükleme isteği`,
    `Veritabanı: ${row.name ?? row.id} (${row.engine})`,
    `Yedek: ${String(backupId).slice(0, 64)}`,
    note ? `Not: ${String(note).slice(0, 1000)}` : "",
  ].filter(Boolean).join("\n");
  return { department: "TECHNICAL", priority: "HIGH", subject: `Yedekten geri yükleme: ${row.name ?? row.engine}`, message: body, serviceId: row.service_id ?? null };
}

export async function requestDatabaseRestore(userId, id, input, { findOwn, createTicket }) {
  const row = await owned(userId, id, findOwn);
  return createTicket(userId, restoreRequestTicket(row, input.backupId, input.note));
}

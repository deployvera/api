/**
 */
export function adminerConnectionFromCoolify(database) {
    return null;
  }

  let internal;
  try {
    internal = new URL(String(database.internal_db_url || ""));
  } catch {
    throw new Error("Coolify PostgreSQL internal URL is invalid");
  }
  }

  const host = internal.hostname;
  const port = Number(internal.port || 5432);
  const databaseName = decodeURIComponent(internal.pathname.replace(/^\/+/, ""));
  const username = decodeURIComponent(internal.username);
  const password = decodeURIComponent(internal.password);
  if (!host || !databaseName || !username || !password || port < 1 || port > 65535) {
    throw new Error("Coolify PostgreSQL connection fields are incomplete");
  }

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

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

import { sanitizeBuildLog } from "./build-log-sanitizer.js";

export function databaseLogLines(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.floor(number), 500) : 200;
}

// Query documents, PostgreSQL DETAIL/STATEMENT lines and MongoDB attr objects
// can contain customer data. Return operational messages only, never provider
// metadata or a raw fallback for an unrecognized log format.
export function sanitizeDatabaseLogs(value, engine) {
  const messages = [];
  for (const line of String(value || "").slice(-500_000).split(/\r?\n/)) {
    if (engine === "MONGODB") {
      try {
        const entry = JSON.parse(line.slice(line.indexOf("{")));
        if (typeof entry.msg !== "string" || !/^[IWEFD]$/.test(entry.s)) continue;
        const time = typeof entry.t?.$date === "string" ? entry.t.$date : "";
        messages.push(`${time} ${entry.s} ${entry.msg}`);
      } catch { /* Incomplete and unstructured records are omitted. */ }
    } else {
      const match = line.match(/^(.*?)\b(LOG|WARNING|ERROR|FATAL|PANIC|NOTICE):\s*(.*)$/);
      if (match) {
        const message = /^(?:statement|execute\b|parameters|bind\b)|^duration:.*(?:statement|execute)/i.test(match[3])
          ? "[QUERY REDACTED]" : match[3].replace(/\b(?:DETAIL|STATEMENT|CONTEXT):.*$/, "[DETAIL REDACTED]");
        messages.push(`${match[1]}${match[2]}: ${message}`);
      }
    }
  }
  return sanitizeBuildLog(messages.join("\n"))
    .replace(/\b(?:mongodb(?:\+srv)?|postgres(?:ql)?):\/\/[^\s]+/gi, "[CONNECTION REDACTED]")
    .replace(/\b(password|passwd|secret|token|authorization|credential|api[_-]?key)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/"[^"\n]*"|'[^'\n]*'/g, "[VALUE REDACTED]");
}

export async function readManagedDatabaseLogs(userId, id, lines, { findOwn, getResourceLogs }) {
  const row = await findOwn(userId, id);
  // Defense in depth even when a future DB connection accidentally bypasses RLS.
  if (!row || String(row.user_id) !== String(userId)) {
    throw Object.assign(new Error("Database not found"), { code: "DATABASE_NOT_FOUND" });
  }
  if (!row.coolify_uuid) {
    throw Object.assign(new Error("Database is provisioning"), { code: "DATABASE_CONNECTION_PENDING" });
  }
  const count = databaseLogLines(lines);
  const result = await getResourceLogs("DATABASE", row.coolify_uuid, count);
  const raw = typeof result === "string" ? result : result?.logs;
  if (typeof raw !== "string") throw new Error("Database log response unavailable");
  return { logs: sanitizeDatabaseLogs(raw, row.engine), lines: count, fetchedAt: new Date().toISOString() };
}

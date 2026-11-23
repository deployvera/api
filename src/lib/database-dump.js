// Müşterinin kendi yönetilen PostgreSQL veritabanı için isteğe bağlı mantıksal yedek (indirme) ve geri yükleme.
// API konteyneri müşteri veritabanlarıyla aynı Docker ağındadır ve `pg_dump`/`pg_restore`/`psql` içerir.
// Sırlar komut satırına değil ortam değişkenine konur; hiçbir dosya diske yazılmaz (akış).
import { spawn } from "node:child_process";

export const MAX_DUMP_BYTES = 256 * 1024 * 1024;
export const DUMP_TIMEOUT_MS = 5 * 60_000;
const fail = (code, message) => Object.assign(new Error(message), { code });

export function pgEnvFromUri(uri) {
  const parsed = new URL(uri);
  if (!["postgresql:", "postgres:"].includes(parsed.protocol)) throw fail("DUMP_ENGINE_UNSUPPORTED", "Only PostgreSQL is supported");
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!parsed.hostname || !database || !parsed.username) throw fail("DUMP_CONNECTION_INVALID", "Connection details missing");
  return {
    PGHOST: parsed.hostname, PGPORT: parsed.port || "5432", PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password), PGDATABASE: database, PGCONNECT_TIMEOUT: "10",
    PATH: process.env.PATH,
  };
}

/** `res`'e özel biçimli (-Fc) pg_dump akıtır. Başlık yazılmadan önce komut hata verirse DUMP_FAILED fırlatır. */
export function streamPostgresDump(uri, res, { maxBytes = MAX_DUMP_BYTES, timeoutMs = DUMP_TIMEOUT_MS, spawnFn = spawn } = {}) {
  const env = pgEnvFromUri(uri);
  return new Promise((resolve, reject) => {
    const child = spawnFn("pg_dump", ["-Fc", "--no-owner", "--no-acl"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0, started = false, stderr = "", settled = false;
    const done = (error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve({ bytes }); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(fail("DUMP_TIMEOUT", "Backup timed out")); }, timeoutMs);
    child.stderr.on("data", (chunk) => { if (stderr.length < 2000) stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { child.kill("SIGKILL"); res.destroy(); return done(fail("DUMP_TOO_LARGE", "Database is too large for an instant download")); }
      if (!started) { started = true; res.status(200); res.set({ "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }); }
      if (!res.write(chunk)) { child.stdout.pause(); res.once("drain", () => child.stdout.resume()); }
    });
    res.on("close", () => { if (!settled && child.exitCode === null) child.kill("SIGKILL"); });
    child.on("error", () => done(fail("DUMP_FAILED", "pg_dump could not start")));
    child.on("close", (code) => {
      if (code !== 0) { if (started) res.destroy(); return done(fail("DUMP_FAILED", "pg_dump failed")); }
      if (!started) { res.status(200); res.set({ "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }); }
      res.end(); done();
    });
  });
}

export function restorePostgresFromStream(uri, input, { maxBytes = MAX_DUMP_BYTES, timeoutMs = DUMP_TIMEOUT_MS, spawnFn = spawn } = {}) {
  const env = pgEnvFromUri(uri);
  return new Promise((resolve, reject) => {
    };
    input.on("data", (chunk) => {
      bytes += chunk.length;
    });
  });
}

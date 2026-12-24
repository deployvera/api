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

// Yeni pg_dump/pg_restore, eski sunucuların tanımadığı satırlar üretebilir (örn. SET transaction_timeout, PG17+).
const UNSUPPORTED_LINE = /^SET transaction_timeout = 0;$/;
function lineFilter(write) {
  let carry = "";
  return {
    push(chunk) {
      carry += chunk.toString("utf8");
      const lines = carry.split("\n");
      carry = lines.pop();
      const kept = lines.filter((line) => !UNSUPPORTED_LINE.test(line));
      if (kept.length) write(`${kept.join("\n")}\n`);
    },
    flush() { if (carry && !UNSUPPORTED_LINE.test(carry)) write(carry); carry = ""; },
  };
}

/**
 * Gelen akışı (özel -Fc ya da düz SQL) tek işlemde geri yükler. pg_restore önce SQL'e çevrilir, uyumsuz satırlar
 * süzülür ve `psql --single-transaction` çalıştırır. Kaynak yarıda keserse psql öldürülür; sunucu işlemi geri alır.
 */
export function restorePostgresFromStream(uri, input, { maxBytes = MAX_DUMP_BYTES, timeoutMs = DUMP_TIMEOUT_MS, spawnFn = spawn } = {}) {
  const env = pgEnvFromUri(uri);
  return new Promise((resolve, reject) => {
    let converter = null, psql = null, bytes = 0, head = Buffer.alloc(0), settled = false, started = false;
    const done = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (error) { converter?.kill("SIGKILL"); psql?.kill("SIGKILL"); input.destroy?.(); }
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => done(fail("RESTORE_TIMEOUT", "Restore timed out")), timeoutMs);

    const startPsql = () => {
      psql = spawnFn("psql", ["-v", "ON_ERROR_STOP=1", "--single-transaction", "-q", "-f", "-"], { env, stdio: ["pipe", "ignore", "pipe"] });
      psql.stderr.on("data", () => {});
      psql.stdin.on("error", () => {});
      psql.on("error", () => done(fail("RESTORE_FAILED", "Restore tool could not start")));
      psql.on("close", (code) => code === 0 ? done(null, { bytes }) : done(fail("RESTORE_FAILED", "Restore failed; no changes were applied")));
    };

    const begin = () => {
      started = true;
      startPsql();
      const filter = lineFilter((text) => psql.stdin.write(text));
      if (head.subarray(0, 5).toString("latin1") === "PGDMP") {
        converter = spawnFn("pg_restore", ["--clean", "--if-exists", "--no-owner", "--no-acl", "-f", "-"], { env, stdio: ["pipe", "pipe", "pipe"] });
        converter.stderr.on("data", () => {});
        converter.stdin.on("error", () => {});
        converter.stdout.on("data", (chunk) => filter.push(chunk));
        converter.on("error", () => done(fail("RESTORE_FAILED", "Restore tool could not start")));
        converter.on("close", (code) => {
          if (code !== 0) return done(fail("RESTORE_FAILED", "Restore failed; no changes were applied"));
          filter.flush(); psql.stdin.end();
        });
        converter.stdin.write(head);
        sink = (chunk) => (converter.stdin.write(chunk) ? true : (converter.stdin.once("drain", () => input.resume()), false));
        finish = () => converter.stdin.end();
      } else {
        filter.push(head);
        sink = (chunk) => { filter.push(chunk); return true; };
        finish = () => { filter.flush(); psql.stdin.end(); };
      }
    };
    let sink = () => true, finish = () => {};

    input.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) return done(fail("RESTORE_TOO_LARGE", "Upload exceeds the size limit"));
      if (!started) { head = Buffer.concat([head, chunk]); if (head.length >= 5) begin(); return; }
      if (!sink(chunk)) input.pause();
    });
    input.on("end", () => {
      if (!started) { if (head.length === 0) return done(fail("RESTORE_EMPTY", "Empty upload")); begin(); }
      finish();
    });
    input.on("error", () => done(fail("RESTORE_FAILED", "Upload interrupted")));
  });
}

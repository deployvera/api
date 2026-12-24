#!/usr/bin/env node
// db/ altındaki .sql dosyalarını TCP üzerinden, tek seferlik uygular.
//
// scripts/migrate.sh yerel docker-compose'a (`docker exec`) bağımlı —
// konteynerin İÇİNDEN çalıştığımız bir dağıtımda (Coolify gibi) docker
// soketi yok, ama veritabanına düz TCP ile ulaşılabiliyor. Bu script aynı
// işi (schema_migrations + SHA-256 checksum, tekrar çalıştırılabilirlik)
// `postgres` paketiyle doğrudan bağlanarak yapıyor.
//
// Ayrıca İLK açılışta iki şeyi kendisi hazırlıyor — Coolify'ın taze
// PostgreSQL kaynağı yalnızca bir `postgres` superuser'ıyla geliyor:
//   1. Hedef veritabanı (DB_NAME) yoksa oluşturur.
//   2. Uygulamanın bağlandığı kısıtlı `hosting_app` rolü yoksa oluşturur,
//      varsa parolasını DB_PASSWORD ile senkron tutar (migration'lardaki
//      `GRANT ... TO hosting_app` ifadeleri bu rol adını sabit bekliyor).
//
// Container her başladığında çalışır (bkz. Dockerfile CMD); hem bootstrap
// hem migration adımları idempotent, tekrar tekrar çalıştırmak güvenli.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const here = dirname(fileURLToPath(import.meta.url));
const dbDir = join(here, "..", "db");

const HOST = process.env.DB_HOST;
const PORT = Number(process.env.DB_PORT || 5432);
const DB_NAME = process.env.DB_NAME;
const OWNER_USER = process.env.DB_OWNER_USER;
const OWNER_PASSWORD = process.env.DB_OWNER_PASSWORD;
const APP_USER = process.env.DB_USER || "hosting_app";
const APP_PASSWORD = process.env.DB_PASSWORD;

for (const [name, value] of Object.entries({
  DB_HOST: HOST, DB_NAME, DB_OWNER_USER: OWNER_USER, DB_OWNER_PASSWORD: OWNER_PASSWORD, DB_PASSWORD: APP_PASSWORD,
})) {
  if (!value) {
    console.error(`✗ ${name} tanımlı değil`);
    process.exit(1);
  }
}

const checksum = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// 026 was corrected after the original release; old installations have
// already run that SQL, so accept its original checksum without replaying it.
const legacyChecksums = new Map();

async function bootstrap() {
  // `postgres` sistem veritabanına bağlanıp hedef DB'yi ve uygulama
  // rolünü hazırlıyoruz — DB_NAME henüz yokken ona bağlanamayız.
  const admin = postgres({
    host: HOST, port: PORT, database: "postgres",
    username: OWNER_USER, password: OWNER_PASSWORD,
    ssl: process.env.DB_SSL === "false" ? false : "require",
  });

  try {
    const [{ exists: dbExists }] = await admin`
      SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${DB_NAME}) AS exists
    `;
    if (!dbExists) {
      console.log(`→ veritabanı oluşturuluyor: ${DB_NAME}`);
      await admin.unsafe(`CREATE DATABASE "${DB_NAME}"`);
    }

    const [{ exists: roleExists }] = await admin`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${APP_USER}) AS exists
    `;
    if (!roleExists) {
      console.log(`→ rol oluşturuluyor: ${APP_USER}`);
      await admin.unsafe(`CREATE ROLE "${APP_USER}" LOGIN PASSWORD '${APP_PASSWORD.replace(/'/g, "''")}'`);
    } else {
      // Parola her açılışta APP_PASSWORD ile senkron tutuluyor — Coolify'da
      // env değişkeni rotasyonu tek noktadan (bu değişken) yönetilebilsin.
      await admin.unsafe(`ALTER ROLE "${APP_USER}" WITH PASSWORD '${APP_PASSWORD.replace(/'/g, "''")}'`);
    }
  } finally {
    await admin.end();
  }
}

/**
 * Dosyayı GERÇEK `psql` ile uyguluyoruz — `postgres` paketinin `unsafe()`u
 * dener denemez: `LANGUAGE sql` fonksiyon gövdeleri gibi çok ifadeli,
 * dolar-tırnaklı metinlerde migrate.sh'nin (psql) sorunsuz çalıştırdığı
 * dosyalar postgres.js üzerinden "relation X does not exist" gibi yanlış
 * hatalar veriyor — psql bu konuda kanıtlanmış, ondan sapmayalım.
 */
function applyWithPsql(contents) {
  execFileSync(
    "psql",
    ["-v", "ON_ERROR_STOP=1", "-h", HOST, "-p", String(PORT), "-U", OWNER_USER, "-d", DB_NAME],
    {
      input: contents,
      env: { ...process.env, PGPASSWORD: OWNER_PASSWORD, PGSSLMODE: process.env.DB_SSL === "false" ? "disable" : "require" },
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
}

async function migrate() {
  // Checksum defteri (schema_migrations okuma/yazma) basit, tek ifadelik
  // sorgular — bunlar için `postgres` paketi sorunsuz.
  const sql = postgres({
    host: HOST, port: PORT, database: DB_NAME,
    username: OWNER_USER, password: OWNER_PASSWORD,
    ssl: process.env.DB_SSL === "false" ? false : "require",
  });

  // Birden çok replika aynı anda açılırsa migration'lar sırayla çalışsın:
  // oturum seviyesinde advisory kilit, AYNI ayrılmış bağlantıda tutulur ve
  // sonda (ya da bağlantı düşünce) serbest kalır. Kilit alınana dek bekler.
  const lock = await sql.reserve();
  try {
    await lock`SELECT pg_advisory_lock(hashtextextended('deployvera:migrate', 0))`;

    await sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
          filename TEXT PRIMARY KEY,
          checksum TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    const files = readdirSync(dbDir).filter((f) => f.endsWith(".sql")).sort();

    // Uygulanmış kayıtlar dosya başına değil, tek sorguda okunur.
    const appliedRows = await sql`SELECT filename, checksum FROM schema_migrations`;
    const applied = new Map(appliedRows.map((row) => [row.filename, row.checksum]));

    for (const file of files) {
      const path = join(dbDir, file);
      const contents = readFileSync(path, "utf8");
      const hash = checksum(contents);

      const existingChecksum = applied.get(file);

      if (existingChecksum !== undefined) {
        if (existingChecksum !== hash && !legacyChecksums.get(file)?.has(existingChecksum)) {
          console.error(`✗ ${file} daha önce farklı içerikle uygulanmış; mevcut migration dosyasını değiştirmeyin`);
          process.exit(1);
        }
        console.log(`↷ ${file} (uygulanmış)`);
        continue;
      }

      console.log(`→ ${file}`);
      applyWithPsql(contents);
      await sql`
        INSERT INTO schema_migrations (filename, checksum) VALUES (${file}, ${hash})
      `;
    }

    console.log("✓ migration tamam");
  } finally {
    await lock`SELECT pg_advisory_unlock(hashtextextended('deployvera:migrate', 0))`.catch(() => {});
    lock.release();
    await sql.end();
  }
}

await bootstrap();
await migrate();

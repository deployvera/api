import { adminerConnectionFromCoolify, managedDatabaseProviderStatus, managedDatabaseRemovalAllowed, managedDatabaseUri, MANAGED_ENGINES } from "./managed-database.js";

const connection = adminerConnectionFromCoolify({
  database_type: "standalone-postgresql",
  internal_db_url: "postgresql://app%40user:p%40ss@postgres.internal:5432/example_db",
});
if (
  connection.engine !== "pgsql" ||
  connection.host !== "postgres.internal" ||
  connection.port !== 5432 ||
  connection.databaseName !== "example_db" ||
  connection.username !== "app@user" ||
  connection.password !== "p@ss"
) {
  console.error("✗ Coolify PostgreSQL bağlantısı ayrıştırılamadı");
  process.exit(1);
}

if (adminerConnectionFromCoolify({ database_type: "standalone-redis" }) !== null) {
  console.error("✗ Redis yanlışlıkla Adminer bağlantısı kabul edildi");
  process.exit(1);
}

const now = Date.parse("2026-09-20T10:30:00Z");
if (
  managedDatabaseProviderStatus("exited:unhealthy", "2026-09-20T10:29:00Z", now) !== "PROVISIONING" ||
  managedDatabaseProviderStatus("exited:unhealthy", "2026-09-20T10:20:00Z", now) !== "FAILED" ||
  managedDatabaseProviderStatus("running:healthy", "2026-09-20T10:29:00Z", now) !== "RUNNING"
) {
  console.error("✗ yönetilen veritabanı başlangıç durumları doğru sınıflandırılmadı");
  process.exit(1);
}

// Connection strings: one place builds them for every engine.
const uuid = "abcd1234efgh5678";
const base = { coolify_uuid: uuid, database_name: "app", username: "deployvera" };
const expectUri = (label, actual, uri, variable) => {
  if (actual.uri !== uri || actual.variable !== variable) {
    console.error(`✗ ${label}: beklenen ${uri} (${variable}), gelen ${actual.uri} (${variable === actual.variable ? "" : actual.variable})`);
    process.exit(1);
  }
};
expectUri("PostgreSQL yedek adres", managedDatabaseUri({ row: { ...base, engine: "POSTGRESQL" }, password: "p@ss" }),
  `postgresql://deployvera:p%40ss@dv-${uuid}:5432/app`, "DATABASE_URL");
expectUri("MySQL yedek adres", managedDatabaseUri({ row: { ...base, engine: "MYSQL" }, password: "p@ss" }),
  `mysql://deployvera:p%40ss@dv-${uuid}:3306/app`, "DATABASE_URL");
expectUri("MongoDB yedek adres", managedDatabaseUri({ row: { ...base, engine: "MONGODB" }, password: "p@ss" }),
  `mongodb://deployvera:p%40ss@dv-${uuid}:27017/app?authSource=admin`, "DATABASE_URL");
expectUri("Redis yedek adres", managedDatabaseUri({ row: { ...base, engine: "REDIS", username: "default" }, password: "p@ss" }),
  `redis://default:p%40ss@dv-${uuid}:6379/0`, "REDIS_URL");
expectUri("Redis sağlayıcı adresi iç ağ adresine çevrilir",
  managedDatabaseUri({ row: { ...base, engine: "REDIS" }, password: "x", providedUri: "redis://default:from-coolify@some-container:6379/0" }),
  `redis://default:from-coolify@dv-${uuid}:6379/0`, "REDIS_URL");
expectUri("Redis parola-only sağlayıcı adresi kabul edilir",
  managedDatabaseUri({ row: { ...base, engine: "REDIS" }, password: "x", providedUri: "redis://:only-pass@some-container:6379" }),
  `redis://:only-pass@dv-${uuid}:6379/0`, "REDIS_URL");
expectUri("PostgreSQL sağlayıcı adresi veritabanı adını korur",
  managedDatabaseUri({ row: { ...base, engine: "POSTGRESQL" }, password: "x", providedUri: "postgres://u:pw@old-host:5555/other" }),
  `postgresql://u:pw@dv-${uuid}:5432/app`, "DATABASE_URL");
// A provider URL of another engine or with injected content is never trusted.
expectUri("yanlış motor adresi yedek adrese düşer",
  managedDatabaseUri({ row: { ...base, engine: "REDIS" }, password: "pw", providedUri: "postgres://u:pw@h:5432/x" }),
  `redis://default:pw@dv-${uuid}:6379/0`, "REDIS_URL");
expectUri("satır sonu içeren adres reddedilir",
  managedDatabaseUri({ row: { ...base, engine: "REDIS" }, password: "pw", providedUri: "redis://default:pw@h:6379/0\r\nCONFIG SET" }),
  `redis://default:pw@dv-${uuid}:6379/0`, "REDIS_URL");
let threw = false;
try { managedDatabaseUri({ row: { ...base, engine: "REDIS" }, password: "" }); } catch { threw = true; }
if (!threw) { console.error("✗ parolasız Redis adresi üretildi"); process.exit(1); }
if (JSON.stringify(Object.keys(MANAGED_ENGINES)) !== JSON.stringify(["POSTGRESQL", "MONGODB", "MYSQL", "REDIS", "VALKEY"]) || MANAGED_ENGINES.REDIS.port !== 6379) {
  console.error("✗ yönetilen motor tablosu beklenen değerlerde değil");
  process.exit(1);
}

// Removal rules: a single delete needs an active, paid-up service; deleting a whole service's resources
// happens after it was cancelled (the delete route requires CANCELLED) and must not be blocked.
const removal = (status, overdue = false) => ({ service_status: status, service_payment_overdue: overdue });
if (
  !managedDatabaseRemovalAllowed(removal("ACTIVE")) ||
  managedDatabaseRemovalAllowed(removal("ACTIVE", true)) ||
  managedDatabaseRemovalAllowed(removal("CANCELLED")) ||
  !managedDatabaseRemovalAllowed(removal("CANCELLED"), { forServiceDeletion: true }) ||
  !managedDatabaseRemovalAllowed(removal("CANCELLED", true), { forServiceDeletion: true }) ||
  managedDatabaseRemovalAllowed(removal("ACTIVE"), { forServiceDeletion: true }) ||
  managedDatabaseRemovalAllowed(removal("TERMINATED"), { forServiceDeletion: true })
) {
  console.error("✗ yönetilen veritabanı silme koşulları beklenen gibi değil");
  process.exit(1);
}

console.log("✓ managed PostgreSQL Adminer metadata smoke test passed");

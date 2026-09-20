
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

console.log("✓ managed PostgreSQL Adminer metadata smoke test passed");

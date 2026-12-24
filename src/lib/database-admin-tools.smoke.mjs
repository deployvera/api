// Tarayıcı veritabanı araçları (Adminer/phpMyAdmin/Redis Commander):
// araç allowlist'i, sahiplik/hizmet kapısı, bilet üretimi, rota korumaları ve
// phpMyAdmin/Redis Commander yapılandırma sabitlemesi. Ağ/DB gerektirmez.
import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import {
  DATABASE_SESSION_TOOLS,
  databaseSessionTool,
  managedAdminAccessProblem,
  redisConnectionFromCoolify,
} from "./managed-database.js";
import { adminTicketPayload, createAdminTicketIssuer, TICKET_PREFIXES } from "./database-admin-tickets.js";
import {
  isBlockedPath, readCookie, redisTargetFromTicket, sameSecret, sessionIdFromPath, sessionTtlSeconds,
  TICKET_PREFIX as GATEWAY_REDIS_PREFIX, validTicket,
} from "../../adminer/redis-commander/session-policy.mjs";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");

// --- Araç allowlist'i --------------------------------------------------------
assert.equal(databaseSessionTool(undefined), "adminer", "missing tool keeps Adminer");
assert.equal(databaseSessionTool(""), "adminer");
assert.equal(databaseSessionTool("phpmyadmin"), "phpmyadmin");
for (const bad of ["PHPMYADMIN", "redis-commander", "__proto__", "constructor", ["adminer"], { tool: "adminer" }, 1]) {
  assert.equal(databaseSessionTool(bad), null, `tool rejected: ${JSON.stringify(bad)}`);
}
assert.deepEqual(DATABASE_SESSION_TOOLS.phpmyadmin, ["MYSQL"], "phpMyAdmin is MySQL-only");

// --- Hizmet/motor/durum kapısı ----------------------------------------------
const row = { engine: "MYSQL", service_status: "ACTIVE", service_payment_overdue: false, coolify_uuid: "abc123def", status: "RUNNING" };
assert.equal(managedAdminAccessProblem(row, ["MYSQL"]), null);
assert.equal(managedAdminAccessProblem({ ...row, service_status: "SUSPENDED" }, ["MYSQL"]).code, "SERVICE_INACTIVE");
assert.equal(managedAdminAccessProblem({ ...row, service_payment_overdue: true }, ["MYSQL"]).code, "SERVICE_INACTIVE");
assert.equal(managedAdminAccessProblem({ ...row, engine: "POSTGRESQL" }, ["MYSQL"]).code, "DATABASE_ADMIN_UNSUPPORTED");
assert.equal(managedAdminAccessProblem({ ...row, status: "STOPPED" }, ["MYSQL"]).code, "DATABASE_CONNECTION_PENDING");
assert.equal(managedAdminAccessProblem({ ...row, coolify_uuid: null }, ["MYSQL"]).code, "DATABASE_CONNECTION_PENDING");

// --- Coolify Redis bağlantısı ----------------------------------------------
assert.deepEqual(
  redisConnectionFromCoolify({ database_type: "standalone-redis", internal_db_url: "redis://default:p%40ss@r3dis-uuid:6379/0" }),
  { host: "r3dis-uuid", port: 6379, username: "default", password: "p@ss", db: 0 },
);
for (const database of [
  { database_type: "standalone-postgresql", internal_db_url: "redis://default:x@h:6379/0" },
  { database_type: "standalone-redis", internal_db_url: "postgres://u:x@h:5432/db" },
  { database_type: "standalone-redis", internal_db_url: "redis://default:@h:6379/0" },
  { database_type: "standalone-redis", internal_db_url: "redis://default:x@h:7000/0" },
  { database_type: "standalone-redis", internal_db_url: "redis://default:x@h:6379/0\r\nCONFIG SET" },
  { database_type: "standalone-redis", internal_db_url: "not a url" },
]) assert.equal(redisConnectionFromCoolify(database), null, `untrusted provider URL ignored: ${database.internal_db_url}`);

// --- Bilet üretimi: önek, kısa TTL, yanıtta sır yok --------------------------
const writes = [];
const issue = createAdminTicketIssuer({ set: async (...args) => { writes.push(args); } }, 45);
const mysqlTarget = { engine: "mysql", host: "mysql-uuid", port: 3306, databaseName: "app", username: "u", password: "secret-pw" };
const pma = await issue("phpmyadmin", mysqlTarget);
assert.match(pma.ticket, /^[A-Za-z0-9_-]{43}$/);
assert.deepEqual(Object.keys(pma).sort(), ["expiresInSeconds", "ticket"], "only an opaque ticket is returned");
assert.equal(writes[0][0], `pmaadmin:ticket:${pma.ticket}`);
assert.deepEqual(writes[0][2], { EX: 45 });
assert.deepEqual(JSON.parse(writes[0][1]), { engine: "mysql", host: "mysql-uuid", port: 3306, database: "app", username: "u", password: "secret-pw" });
assert.throws(() => adminTicketPayload("phpmyadmin", { ...mysqlTarget, engine: "pgsql" }), TypeError, "phpMyAdmin never gets PostgreSQL");
assert.throws(() => adminTicketPayload("adminer", { ...mysqlTarget, port: 70000 }), TypeError);
assert.throws(() => adminTicketPayload("unknown", mysqlTarget), TypeError);
const redisTicket = await issue("redis", { host: "r3dis-uuid", port: 6379, password: "pw" });
assert.equal(writes[1][0], `redisadmin:ticket:${redisTicket.ticket}`);
assert.deepEqual(JSON.parse(writes[1][1]), { host: "r3dis-uuid", port: 6379, username: "default", password: "pw", db: 0 });
assert.throws(() => adminTicketPayload("redis", { host: "h", port: 6379, password: "pw", db: 99 }), TypeError);
assert.equal(adminTicketPayload("redis", { host: "h", port: 6379, password: "pw", owner: "a".repeat(32) }).owner, "a".repeat(32));
assert.equal(adminTicketPayload("redis", { host: "h", port: 6379, password: "pw", owner: "alice" }).owner, undefined, "only opaque owner digests");
assert.notEqual((await issue("adminer", mysqlTarget)).ticket, pma.ticket, "tickets are random");

// --- Sahiplik ve araç seçimi: managed-databases.js fonksiyonları sahte bağımlılıkla
class ManagedDatabaseError extends Error { constructor(code) { super(code); this.code = code; } }
const services = read("./managed-databases.js");
const extract = (name) => services.match(new RegExp(`(?:export )?(async function ${name}\\([\\s\\S]*?\\n})`))[1];
const rows = {
  mysql: { ...row, user_id: "alice", database_name: "app", username: "u", password_encrypted: "enc" },
  pg: { ...row, user_id: "alice", engine: "POSTGRESQL", database_name: "app", username: "u", password_encrypted: "enc" },
  redis: { ...row, user_id: "alice", engine: "REDIS", coolify_uuid: "r3dis-uuid", password_encrypted: "enc" },
};
const issued = [];
const context = {
  ManagedDatabaseError, managedAdminAccessProblem, redisConnectionFromCoolify, DATABASE_SESSION_TOOLS,
  MANAGED_ENGINES: { REDIS: { port: 6379 } },
  findOwn: async (userId, id) => {
    if (userId !== "alice" || !rows[id]) throw new ManagedDatabaseError("DATABASE_NOT_FOUND");
    return rows[id];
  },
  coolify: { getManagedDatabase: async () => ({ database_type: "unknown" }) },
  adminerConnectionFromCoolify: () => null,
  decrypt: () => "stored-pw",
  issueDatabaseAdminTicket: async (target) => { issued.push(["adminer", target]); return { ticket: "t" }; },
  issuePhpMyAdminTicket: async (target) => { issued.push(["phpmyadmin", target]); return { ticket: "t" }; },
  issueRedisAdminTicket: async (target) => { issued.push(["redis", target]); return { ticket: "t" }; },
};
context.crypto = (await import("node:crypto")).default;
const ownerFn = services.match(/const redisSessionOwner = .*;/)[0];
const sessionFns = runInNewContext(`${ownerFn}\n${["findOwnForAdminTool", "issueManagedDatabaseSession", "managedRedisTarget", "issueManagedRedisSession"]
  .map(extract).join("\n")}\n({ issueManagedDatabaseSession, issueManagedRedisSession })`, context);
await assert.rejects(sessionFns.issueManagedDatabaseSession("bob", "mysql", "phpmyadmin"), { code: "DATABASE_NOT_FOUND" }, "other tenant");
await assert.rejects(sessionFns.issueManagedRedisSession("bob", "redis"), { code: "DATABASE_NOT_FOUND" }, "other tenant (Redis)");
await assert.rejects(sessionFns.issueManagedDatabaseSession("alice", "pg", "phpmyadmin"), { code: "DATABASE_ADMIN_UNSUPPORTED" });
await assert.rejects(sessionFns.issueManagedDatabaseSession("alice", "mysql", "nope"), { code: "DATABASE_ADMIN_TOOL_INVALID" });
await assert.rejects(sessionFns.issueManagedRedisSession("alice", "mysql"), { code: "DATABASE_ADMIN_UNSUPPORTED" });
rows.redis = { ...rows.redis, service_status: "SUSPENDED" };
await assert.rejects(sessionFns.issueManagedRedisSession("alice", "redis"), { code: "SERVICE_INACTIVE" });
rows.redis = { ...rows.redis, service_status: "ACTIVE" };
assert.equal(issued.length, 0, "no ticket before every check passes");
await sessionFns.issueManagedDatabaseSession("alice", "mysql", "phpmyadmin");
await sessionFns.issueManagedDatabaseSession("alice", "pg");
await sessionFns.issueManagedRedisSession("alice", "redis");
assert.deepEqual(issued.map(([tool, target]) => [tool, target.engine ?? null, target.host, target.port]),
  [["phpmyadmin", "mysql", "abc123def", 3306], ["adminer", "pgsql", "abc123def", 5432], ["redis", null, "r3dis-uuid", 6379]]);
assert.equal(issued[2][1].password, "stored-pw");
assert.match(issued[2][1].owner, /^[a-f0-9]{32}$/, "Redis ticket carries an opaque per-account owner for the gateway cap");
assert.ok(!issued[2][1].owner.includes("alice"));

// --- Rota korumaları ve hesap onayı kapsamı ----------------------------------
const routes = appSource;
const guards = "requireAuth,\\s*requirePrivilegedAccountUnlock,\\s*requireAccountReauth,\\s*managedDatabaseMutationLimiter";
assert.match(routes, new RegExp(`"/managed-databases/:id/redis-session",\\s*${guards}`));
assert.match(routes, new RegExp(`"/managed-databases/:id/session",\\s*${guards}`));
assert.match(routes, /const tool = databaseSessionTool\(req\.body\?\.tool\);\s*if \(!tool\)/);
assert.match(routes, /`\$\{base\}\/redis\/\?ticket=\$\{encodeURIComponent\(ticket\)\}`/);
assert.match(routes, /tool === "phpmyadmin" \? "pma-launch\.php" : "launch\.php"/);
const scope = runInNewContext(`${routes.match(/const ACCOUNT_REAUTH_PATH = .*;/)[0]}\nACCOUNT_REAUTH_PATH`);
assert.ok(scope.test("/managed-databases/abc/redis-session"));
assert.ok(scope.test("/managed-databases/abc/session"));
assert.ok(!scope.test("/managed-databases/abc/redis-session/extra"));

// --- Redis Commander gateway kuralları ---------------------------------------
assert.equal(GATEWAY_REDIS_PREFIX, TICKET_PREFIXES.redis, "API and gateway agree on the Redis ticket key");
assert.ok(validTicket(redisTicket.ticket) && !validTicket("../x") && !validTicket(`${redisTicket.ticket}x`));
assert.deepEqual(redisTargetFromTicket(JSON.stringify({ host: "r3dis-uuid", port: 6379, password: "pw" })),
  { host: "r3dis-uuid", port: 6379, username: "default", password: "pw", db: 0, owner: null });
for (const bad of [{ host: "10.0.0.5", port: 6379, password: "pw" }, { host: "evil.example", port: 6379, password: "pw" },
  { host: "h", port: 6379, password: "" }, { host: "h", port: 0, password: "pw" }, { host: "h", port: 6379, password: "pw", db: 16 }]) {
  assert.equal(redisTargetFromTicket(JSON.stringify(bad)), null, `gateway refuses ${JSON.stringify(bad)}`);
}
assert.equal(redisTargetFromTicket("{"), null);
for (const path of ["/login", "/LOGIN", "/login/detectDb", "//login", "/%6cogin", "/logout/R:h:6379:0", "/%E0%A4%A"]) assert.ok(isBlockedPath(path), path);
for (const path of ["/", "/connections", "/apiv2/keys/x/*", "/signin", "/loginx"]) assert.ok(!isBlockedPath(path), path);
assert.equal(sessionIdFromPath(`/redis/s/${"a".repeat(48)}/apiv2`), "a".repeat(48));
assert.equal(sessionIdFromPath(`/redis/s/${"a".repeat(47)}/`), null);
assert.equal(readCookie("x=1; dv_redis=abc; y=2", "dv_redis"), "abc");
assert.ok(sameSecret("abc", "abc") && !sameSecret("abc", "abd") && !sameSecret(null, "abc"));
assert.equal(sessionTtlSeconds("999999"), 1800);
const gateway = read("../../adminer/redis-commander/gateway.mjs");
assert.match(gateway, /ticketStore\.getDel\(`\$\{TICKET_PREFIX\}\$\{ticket\}`\)/, "Redis ticket is consumed with GETDEL");
assert.match(gateway, /\.listen\(PORT, '127\.0\.0\.1'\)/);
assert.match(read("../../adminer/redis-commander/worker.mjs"), /app\.listen\(0, '127\.0\.0\.1'/);
const lock = JSON.parse(read("../../adminer/redis-commander/package-lock.json"));
assert.equal(lock.packages["node_modules/redis-commander"].version, "0.9.0", "Redis Commander pinned by lockfile");

// --- phpMyAdmin yapılandırma sabitlemesi -------------------------------------
const config = read("../../adminer/phpmyadmin/config.inc.php");
const setting = (key, value) => assert.match(config, new RegExp(`^\\$cfg${key.replace(/[[\]$]/g, "\\$&")} = ${value};$`, "m"), key);
setting("['Servers'][$i]['auth_type']", "'signon'");
setting("['Servers'][$i]['SignonSession']", "'DVPMASESSID'");
setting("['Servers'][$i]['SignonURL']", "'/pma-launch.php'");
setting("['Servers'][$i]['LogoutURL']", "'/pma-logout.php'");
setting("['Servers'][$i]['AllowRoot']", "false");
setting("['Servers'][$i]['AllowNoPassword']", "false");
for (const [key, value] of [["AllowArbitraryServer", "false"], ["AllowUserDropDatabase", "false"], ["UploadDir", "''"], ["SaveDir", "''"],
  ["ShowPhpInfo", "false"], ["VersionCheck", "false"], ["ShowChgPassword", "false"], ["SendErrorReports", "'never'"], ["ServerDefault", "1"]]) {
  setting(`['${key}']`, value);
}
assert.equal(config.match(/\$i = /g).length, 1, "single server entry");
assert.doesNotMatch(config, /\$i\+\+|\['auth_type'\] = '(?:cookie|config|http)'/);
const gate = read("../../adminer/pma-gate.php");
assert.match(gate, /const DV_PMA_SIGNON_SESSION = 'DVPMASESSID';/);
assert.match(gate, /hash_equals\(dv_pma_gate_mac\(\$key, \$sessionId, \$expiresAt\), \$parts\[2\]\)/);
const launch = read("../../adminer/pma-launch.php");
assert.match(launch, new RegExp(`const DV_PMA_TICKET_PREFIX = '${TICKET_PREFIXES.phpmyadmin}';`));
assert.match(launch, /\$redis->getDel\(DV_PMA_TICKET_PREFIX \. \$ticket\)/, "phpMyAdmin ticket is consumed with GETDEL");
assert.match(launch, /\(\$target\['engine'\] \?\? null\) !== 'mysql'/);
assert.match(launch, /session_regenerate_id\(true\);/);
const prepend = read("../../adminer/enforce-prepend.php");
assert.match(prepend, /if \(str_starts_with\(\$script, '\/phpmyadmin\/'\) \|\| str_starts_with\(\$scriptFile, '\/var\/www\/html\/phpmyadmin\/'\)\) \{\s*require_once '\/opt\/dbadmin\/pma-gate\.php';[\s\S]*?if \(!dv_pma_gate_valid\(\$_COOKIE, time\(\)\)\)/);
assert.match(prepend, /foreach \(\[\$_GET, \$_POST, \$_REQUEST\] as \$input\)[\s\S]*?strtolower\(trim\(\$format\)\) === 'ldi'/);
setting("['SessionSavePath']", "'/var/lib/phpmyadmin/sessions'");
assert.match(gate, /const DV_PMA_SESSION_DIR = '\/var\/lib\/phpmyadmin\/sessions';/);
assert.match(launch, /session_save_path\(DV_PMA_SESSION_DIR\);\nsession_name\(DV_PMA_SIGNON_SESSION\);/, "signon sessions are stored apart from Adminer sessions");
const dockerfile = read("../../adminer/Dockerfile");
assert.match(dockerfile, /^ARG PHPMYADMIN_VERSION=5\.2\.3$/m);
assert.match(dockerfile, /^ARG PHPMYADMIN_SHA256=[a-f0-9]{64}$/m);
assert.match(dockerfile, /echo "\$\{PHPMYADMIN_SHA256\}  \/tmp\/phpmyadmin\.tar\.xz" \| sha256sum -c -/);
for (const removed of ["setup", "examples", "show_config_errors.php", "config.sample.inc.php"]) {
  assert.match(dockerfile, new RegExp(`/var/www/html/phpmyadmin/${removed.replace(".", "\\.")} \\\\`), `${removed} is not shipped`);
}
assert.match(dockerfile, /COPY pma-gate\.php \/opt\/dbadmin\/pma-gate\.php/, "gate helper lives outside the web root");
assert.match(dockerfile, /echo 'mysqli\.allow_local_infile = Off'/);
assert.match(dockerfile, /RUN npm ci --ignore-scripts --omit=dev --omit=optional\nCOPY redis-commander\/ \.\/\nRUN node harden\.mjs/);
assert.match(read("../../adminer/phpmyadmin.conf"), /RedirectMatch 404 \^\/phpmyadmin\/\(libraries\|templates\|vendor\|sql\|setup\|examples/);

console.log("✓ database admin tools: tool allowlist, ownership/service gates, tickets, route guards, Redis gateway policy, phpMyAdmin pinning");

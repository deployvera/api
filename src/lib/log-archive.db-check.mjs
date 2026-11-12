// log_archive (db/133) veritabanı denetimi.
//
// Tek bağlantılı bir adaptör alır: { query(text, params) => rows }. İki yolla çalışır:
//   * PGlite (Docker'sız): operatör betiği migration'ları uygular ve bu modülü çağırır.
//   * Gerçek Postgres: `node src/lib/log-archive.db-check.mjs` (tek kullanımlık yerel
//     veritabanı gerekir; diğer integration testleriyle aynı ortam kuralları).
// Roller: bağlantı sahibi/süper kullanıcı olarak açılır, uygulama bağlamı için
// SET ROLE hosting_app kullanılır. Test verisi işlem sonunda geri alınır.
import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";
import crypto from "node:crypto";
import { chainHash, sha256Hex, verifyChainSlice } from "./log-archive.js";

const KB5 = 5 * 1024 * 1024;

async function expectError(promise, pattern, label) {
  try { await promise; } catch (error) {
    assert.match(String(error.message), pattern, `${label}: beklenmeyen hata ${error.message}`);
    return;
  }
  assert.fail(`${label}: hata bekleniyordu`);
}

export async function runLogArchiveDbChecks(db) {
  const q = (text, params) => db.query(text, params);
  const asApp = async (fn, { userId = null } = {}) => {
    await q("SET ROLE hosting_app");
    try {
      if (userId) await q("SELECT set_config('app.user_id', $1, false)", [userId]);
      return await fn();
    } finally {
      await q("SELECT set_config('app.user_id', '', false)").catch(() => {});
      await q("RESET ROLE");
    }
  };
  const deploymentId = crypto.randomUUID();
  const otherDeployment = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const customerId = crypto.randomUUID();

  async function append(options) {
    const text = options.text ?? `satir ${crypto.randomUUID()}`;
    const gz = gzipSync(Buffer.from(text));
    const occurred = options.occurredAt ?? new Date();
    const rows = await q(
      `SELECT * FROM log_archive_append($1::uuid, $2::uuid, $3, $4, $5, $6::timestamptz, $7, $8, $9::bytea, $10)`,
      [options.deploymentId ?? null, options.userId ?? null, options.kind ?? "BUILD", options.source ?? "test",
        options.buildRef ?? null, occurred.toISOString(), Buffer.byteLength(text), false, gz, sha256Hex(text)],
    );
    return { row: rows[0], text };
  }
  async function chainRows(key) {
    return (await q("SELECT * FROM admin_log_archive_chain($1, 0, 50)", [key])).map((r) => ({
      ...r, seq: Number(r.seq), occurred_us: Number(r.occurred_us),
    }));
  }

  // --- 1. Yalnız uygulama rolünün erişimi: doğrudan tablo yetkisi yok ---
  await asApp(async () => {
    await expectError(q("SELECT count(*) FROM log_archive"), /permission denied/i, "doğrudan SELECT");
    await expectError(q("DELETE FROM log_archive"), /permission denied/i, "doğrudan DELETE");
    await expectError(q("UPDATE log_archive SET kind = 'BUILD'"), /permission denied/i, "doğrudan UPDATE");
    await expectError(q("INSERT INTO log_archive (chain_key) VALUES ('x')"), /permission denied/i, "doğrudan INSERT");
  });
  console.log("✓ uygulama rolü log_archive tablosuna doğrudan erişemiyor");

  // --- 2. Yazma + idempotens + zincir ---
  const first = await append({ deploymentId, userId, buildRef: "build-1", text: "ilk derleme\nbitti" });
  assert.equal(first.row.inserted, true);
  const dup = await append({ deploymentId, userId, buildRef: "build-1", text: "farkli icerik ayni referans" });
  assert.equal(dup.row.inserted, false, "aynı (deployment, kind, build_ref) ikinci kez eklenmez");
  assert.equal(dup.row.entry_id, first.row.entry_id);
  const second = await append({ deploymentId, userId, kind: "LIFECYCLE", source: "http", text: '{"action":"STOP"}' });
  const third = await append({ deploymentId, userId, buildRef: "build-2", text: "ikinci derleme" });
  await append({ deploymentId: otherDeployment, userId, buildRef: "build-1", text: "baska dagitim" });
  const key = `deployment:${deploymentId}`;
  const rows = await chainRows(key);
  assert.equal(rows.length, 3, "başka dağıtımın satırı bu zincirde olmamalı");
  assert.equal(rows[0].prev_sha256, null);
  assert.equal(rows[1].prev_sha256, rows[0].chain_sha256);
  assert.equal(rows[2].prev_sha256, rows[1].chain_sha256);
  assert.equal(third.row.chain_sha256, rows[2].chain_sha256);
  assert.equal(second.row.inserted, true);
  console.log("✓ ekleme idempotent, zincir dağıtım başına bağlanıyor");

  // --- 3. SQL zincir hash'i ile JS chainHash birebir aynı; doğrulama temiz ---
  for (const row of rows) {
    const js = chainHash({
      prev: row.prev_sha256, contentSha256: row.content_sha256, chainKey: row.chain_key, kind: row.kind,
      source: row.source, buildRef: row.build_ref, occurredUs: row.occurred_us, byteSize: row.byte_size,
      truncated: row.truncated, userId: row.user_id, deploymentId: row.deployment_id,
    });
    assert.equal(js, row.chain_sha256, "JS ve SQL zincir hash'i ayrışmamalı");
  }
  const clean = verifyChainSlice(rows.map((r) => ({ ...r, content: gunzipSync(r.content_gzip).toString("utf8") })));
  assert.equal(clean.ok, true, JSON.stringify(clean));
  console.log("✓ JS zincir hash'i SQL ile aynı ve temiz zincir doğrulanıyor");

  // --- 4. UPDATE / DELETE / TRUNCATE engelli (sahip rolü dahil) ---
  await expectError(q("UPDATE log_archive SET source = 'x' WHERE id = $1", [first.row.entry_id]), /LOG_ARCHIVE_APPEND_ONLY/, "UPDATE");
  await expectError(q("DELETE FROM log_archive WHERE id = $1", [first.row.entry_id]), /LOG_ARCHIVE_APPEND_ONLY/, "DELETE");
  await expectError(q("TRUNCATE log_archive"), /LOG_ARCHIVE_APPEND_ONLY/, "TRUNCATE");
  // Süresi dolmamış satır, purge bayrağı açık olsa bile silinemez.
  await q("BEGIN");
  try {
    await q("SELECT set_config('log_archive.purge', 'on', true)");
    await expectError(q("DELETE FROM log_archive WHERE id = $1", [first.row.entry_id]), /LOG_ARCHIVE_APPEND_ONLY/, "süresi dolmamış DELETE");
  } finally { await q("ROLLBACK"); }
  console.log("✓ UPDATE, DELETE ve TRUNCATE engelli; süresi dolmamış satır purge bayrağıyla bile silinemiyor");

  // --- 5. Zincir kırılmaları algılanıyor (tetikleyici kapatılarak sahip müdahalesi simüle edilir) ---
  const tamper = async (mutate) => {
    await q("ALTER TABLE log_archive DISABLE TRIGGER log_archive_no_update_delete");
    try { await mutate(); } finally { await q("ALTER TABLE log_archive ENABLE TRIGGER log_archive_no_update_delete"); }
  };
  const verified = async () => verifyChainSlice((await chainRows(key)).map((r) => ({
    ...r, content: gunzipSync(r.content_gzip).toString("utf8"),
  })));

  // 5a. Ortadaki içeriğin değiştirilmesi
  await q("BEGIN");
  try {
    await tamper(() => q("UPDATE log_archive SET content_gzip = $1::bytea WHERE id = $2", [gzipSync(Buffer.from("sahte")), second.row.entry_id]));
    const result = await verified();
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 1);
    assert.match(result.reason, /CONTENT_HASH_MISMATCH/);
  } finally { await q("ROLLBACK"); }

  // 5b. Üst veri (örn. IP/kaynak etiketi) değiştirilmesi: içerik hash'i aynı kalır, zincir bozulur
  await q("BEGIN");
  try {
    await tamper(() => q("UPDATE log_archive SET source = 'sahte' WHERE id = $1", [second.row.entry_id]));
    const result = await verified();
    assert.equal(result.ok, false);
    assert.match(result.reason, /CHAIN_HASH_MISMATCH/);
  } finally { await q("ROLLBACK"); }

  // 5c. Ortadaki satırın silinmesi
  await q("BEGIN");
  try {
    await tamper(() => q("DELETE FROM log_archive WHERE id = $1", [second.row.entry_id]));
    const result = await verified();
    assert.equal(result.ok, false);
    assert.match(result.reason, /PREV_LINK_MISMATCH/);
  } finally { await q("ROLLBACK"); }

  // 5d. Geri alma sonrası zincir yine temiz
  assert.equal((await verified()).ok, true);
  console.log("✓ içerik değişikliği, üst veri değişikliği ve ortadan silme doğrulamada yakalanıyor");

  // --- 6. Purge yalnız süresi dolmuş satırları siler ---
  const old = crypto.randomUUID();
  const oldKey = `deployment:${old}`;
  const hash64 = (s) => sha256Hex(s);
  await q(
    `INSERT INTO log_archive (chain_key, deployment_id, kind, source, occurred_at, byte_size, content_gzip,
       content_sha256, chain_sha256, created_at, expires_at)
     VALUES ($1, $2::uuid, 'BUILD', 'test', now() - interval '400 days', 1, $3::bytea, $4, $5,
       now() - interval '400 days', now() - interval '35 days'),
            ($1, $2::uuid, 'BUILD', 'test', now() - interval '10 days', 1, $3::bytea, $4, $6,
       now() - interval '10 days', now() + interval '355 days')`,
    [oldKey, old, gzipSync(Buffer.from("x")), hash64("x"), hash64("a"), hash64("b")],
  );
  assert.equal((await q("SELECT count(*)::int AS n FROM log_archive WHERE chain_key = $1", [oldKey]))[0].n, 2);
  await asApp(async () => {
    const [{ purge_expired_log_archive: purged }] = await q("SELECT purge_expired_log_archive()");
    assert.ok(purged >= 1, "süresi dolan satır silinmeli");
  });
  assert.equal((await q("SELECT count(*)::int AS n FROM log_archive WHERE chain_key = $1", [oldKey]))[0].n, 1, "yalnız süresi dolan silinmeli");
  assert.equal((await chainRows(key)).length, 3, "taze zincir dokunulmamış kalmalı");
  assert.ok((await q("SELECT count(*)::int AS n FROM log_archive WHERE expires_at < now()"))[0].n === 0);
  await asApp(
    () => expectError(q("SELECT purge_expired_log_archive()"), /LOG_ARCHIVE_SERVER_ONLY/, "müşteri bağlamında purge"),
    { userId: customerId },
  );
  console.log("✓ purge yalnız süresi dolmuş satırları siliyor");

  // --- 7. RLS / müşteri bağlamı: başkasının satırı okunamaz, fonksiyonlar sunucu bağlamı ister ---
  await asApp(async () => {
    await expectError(q("SELECT * FROM admin_log_archive_list(NULL, NULL, NULL, NULL, NULL, 10, 0)"), /LOG_ARCHIVE_SERVER_ONLY/, "list");
    await expectError(q("SELECT * FROM admin_log_archive_get($1::uuid)", [first.row.entry_id]), /LOG_ARCHIVE_SERVER_ONLY/, "get");
    await expectError(q("SELECT * FROM admin_log_archive_chain($1, 0, 10)", [key]), /LOG_ARCHIVE_SERVER_ONLY/, "chain");
    await expectError(q("SELECT * FROM log_archive_append(NULL, NULL, 'LIFECYCLE', 'x', NULL, now(), 1, false, '\\x00'::bytea, $1)", [hash64("z")]), /LOG_ARCHIVE_SERVER_ONLY/, "append");
  }, { userId: customerId });
  // Savunma derinliği: tablo yetkisi verilse bile RLS (politikasız) satır döndürmez.
  await q("BEGIN");
  try {
    await q("GRANT SELECT ON log_archive TO hosting_app");
    await asApp(async () => {
      const visible = await q("SELECT id FROM log_archive");
      assert.equal(visible.length, 0, "RLS müşteri rolüne satır göstermemeli");
    }, { userId: customerId });
  } finally { await q("ROLLBACK"); }
  // Sunucu bağlamı (app.user_id yok): yönetici fonksiyonları çalışır.
  await asApp(async () => {
    const list = await q("SELECT * FROM admin_log_archive_list($1::uuid, NULL, NULL, NULL, NULL, 10, 0)", [deploymentId]);
    assert.equal(list.length, 3);
    assert.ok(!("content_gzip" in list[0]), "liste içerik taşımamalı");
    const [entry] = await q("SELECT * FROM admin_log_archive_get($1::uuid)", [first.row.entry_id]);
    assert.equal(gunzipSync(entry.content_gzip).toString("utf8"), first.text);
    assert.equal(sha256Hex(first.text), entry.content_sha256);
  });
  console.log("✓ müşteri bağlamı ve RLS arşivi okuyamıyor; sunucu bağlamı okuyabiliyor");

  // --- 8. Sınırlar ---
  await expectError(q(
    "SELECT * FROM log_archive_append(NULL, NULL, 'BUILD', 'x', NULL, now(), 1, false, $1::bytea, $2)",
    [Buffer.alloc(KB5 + 1), hash64("big")],
  ), /LOG_ARCHIVE_ENTRY_TOO_LARGE/, "5 MB sınırı");
  await expectError(q("SELECT * FROM log_archive_append(NULL, NULL, 'BUILD', 'x', NULL, now(), 1, false, '\\x00'::bytea, 'abc')"), /INVALID_LOG_ARCHIVE_HASH/, "geçersiz hash");
  await expectError(q("SELECT * FROM log_archive_append(NULL, NULL, 'BUILD', 'x', NULL, now(), 1, false, '\\x00'::bytea, $1, 30)", [hash64("r")]), /INVALID_LOG_ARCHIVE_RETENTION/, "1 yıldan kısa saklama");
  await expectError(q("SELECT * FROM log_archive_append(NULL, NULL, 'BOGUS', 'x', NULL, now(), 1, false, '\\x00'::bytea, $1)", [hash64("k")]), /check constraint|violates/i, "geçersiz tür");
  console.log("✓ boyut, hash, saklama süresi ve tür sınırları uygulanıyor");

  // Temizlik: tetikleyici sahibi olarak test satırlarını geri almak yerine ayrı anahtarlarla bırakılır;
  // çağıran taraf (tek kullanımlık DB) gerekirse sıfırlar.
  console.log("log-archive db-check: OK");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { default: postgres } = await import("postgres");
  if (process.env.NODE_ENV !== "test" || !["127.0.0.1", "localhost", "::1"].includes(process.env.DB_HOST)) {
    throw new Error("Tek kullanımlık yerel veritabanı gerekli (NODE_ENV=test, loopback DB_HOST)");
  }
  const sqlClient = postgres({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
    // Tetikleyiciyi kapatma/SET ROLE için sahip rolü gerekir (CI: DB_OWNER).
    username: process.env.DB_OWNER || process.env.DB_USER,
    password: process.env.DB_OWNER_PASSWORD || process.env.DB_PASSWORD, database: process.env.DB_NAME, max: 1,
  });
  try {
    await runLogArchiveDbChecks({ query: async (text, params = []) => [...(await sqlClient.unsafe(text, params))] });
  } finally { await sqlClient.end(); }
}

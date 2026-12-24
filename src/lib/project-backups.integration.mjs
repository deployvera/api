import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// db/252: anlık görüntü ve geri yükleme isteği satır sahibine kapalı (RLS); volume dizini uygulama rolüne kapalı,
// yalnız kaynak uuid'i önekiyle ve sunucu bağlamında okunur; yönetici görünümü müşteri başına toplar.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const { withUser } = await import("./db-context.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const ids = [];
const stamps = ["20991201T020000Z", "20991202T020000Z"];
const mkUser = async (tag) => {
  const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${`${tag}-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
  ids.push(u.id);
  return u.id;
};
try {
  const [plan] = await owner`SELECT id FROM plans LIMIT 1`;
  const A = await mkUser("backup-a");
  const B = await mkUser("backup-b");
  const svc = async (userId) => (await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${userId},${plan.id},0,'ACTIVE') RETURNING id`)[0].id;
  const uuidA = `a${crypto.randomBytes(11).toString("hex")}`;
  const uuidB = `b${crypto.randomBytes(11).toString("hex")}`;
  const dep = async (userId, uuid) => (await owner`INSERT INTO deployments(user_id,service_id,name,status,coolify_app_uuid)
    VALUES (${userId},${await svc(userId)},'yedek deneme','LIVE',${uuid}) RETURNING id`)[0].id;
  const dA = await dep(A, uuidA);
  const dB = await dep(B, uuidB);

  // Host'un yazdığı dizin: A'nın uygulama + servis biçimli volume'leri, B'ninki ve öneki benzeyen yabancı bir volume.
  for (const stamp of stamps) {
    await owner`INSERT INTO volume_backups (stamp, volume, size_bytes) VALUES
      (${stamp}, ${`${uuidA}-dv-data`}, 100), (${stamp}, ${`${uuidA}_uploads`}, 50),
      (${stamp}, ${`${uuidB}-dv-data`}, 7), (${stamp}, ${`${uuidA}x-baska`}, 999)`;
  }
  const volumesA = await sql`SELECT * FROM project_volume_backups(${uuidA})`;
  assert.deepEqual(volumesA.map((r) => r.volume).sort(), [`${uuidA}-dv-data`, `${uuidA}-dv-data`, `${uuidA}_uploads`, `${uuidA}_uploads`].sort(),
    "yalnız '<uuid>-' ve '<uuid>_' önekleri; benzer önekli yabancı volume dönmez");
  assert.equal(volumesA[0].stamp, stamps[1], "yeni tarih önce");
  assert.equal((await sql`SELECT * FROM project_volume_backups(${"x' OR '1'='1"})`).length, 0, "geçersiz uuid boş döner");
  await assert.rejects(sql`SELECT * FROM volume_backups LIMIT 1`, /permission denied/, "uygulama rolü dizini doğrudan okuyamaz");
  await assert.rejects(withUser(A, (tx) => tx`SELECT * FROM project_volume_backups(${uuidA})`), /ADMIN_SERVER_ONLY/);
  await assert.rejects(withUser(A, (tx) => tx`SELECT * FROM admin_backup_overview()`), /ADMIN_SERVER_ONLY/);

  // RLS: A'nın anlık görüntüsü ve isteği B'ye görünmez; B, A'nın dağıtımına satır yazamaz.
  await withUser(A, (tx) => tx`INSERT INTO project_config_snapshots (user_id, deployment_id, kind, env_count, payload_enc)
    VALUES (${A}, ${dA}, 'MANUAL', 2, 'v1:x')`);
  await withUser(A, (tx) => tx`INSERT INTO volume_restore_requests (user_id, deployment_id, volume, stamp)
    VALUES (${A}, ${dA}, ${`${uuidA}-dv-data`}, ${stamps[1]})`);
  assert.equal((await withUser(B, (tx) => tx`SELECT id FROM project_config_snapshots WHERE deployment_id = ${dA}`)).length, 0);
  assert.equal((await withUser(B, (tx) => tx`SELECT id FROM volume_restore_requests WHERE deployment_id = ${dA}`)).length, 0);
  await assert.rejects(withUser(B, (tx) => tx`INSERT INTO project_config_snapshots (user_id, deployment_id, kind, env_count, payload_enc)
    VALUES (${A}, ${dA}, 'MANUAL', 0, 'v1:x')`), /row-level security/);
  // Aynı volume için ikinci açık istek reddedilir (23505).
  await assert.rejects(withUser(A, (tx) => tx`INSERT INTO volume_restore_requests (user_id, deployment_id, volume, stamp)
    VALUES (${A}, ${dA}, ${`${uuidA}-dv-data`}, ${stamps[0]})`), (error) => error.code === "23505");
  await assert.rejects(withUser(A, (tx) => tx`INSERT INTO volume_restore_requests (user_id, deployment_id, volume, stamp)
    VALUES (${A}, ${dA}, '../../etc', ${stamps[0]})`), /check constraint/);

  // Servis deposu (gerçek SQL): ekleme, sıralı liste, dağıtıma bağlı okuma ve budama son N'i tutar.
  const { snapshotStore, volumeStore } = await import("./project-backups-service.js");
  const { encrypt, decrypt } = await import("../config/crypto.js");
  for (let i = 0; i < 4; i += 1) {
    await snapshotStore.insert(A, { deployment_id: dA, kind: "SCHEDULED", commit_sha: null, env_count: i,
      payload_enc: encrypt(JSON.stringify({ i }), `project-config:${dA}`) });
  }
  await snapshotStore.insert(A, { deployment_id: dA, kind: "MANUAL", commit_sha: null, env_count: 99, payload_enc: "v1:x" });
  await snapshotStore.prune(A, dA, "SCHEDULED", 3);
  const kept = await snapshotStore.list(A, dA);
  // Elle alınan (99) ve testin başındaki MANUAL (2) korunur; SCHEDULED'dan son 3 kalır.
  assert.deepEqual(kept.map((r) => r.env_count).sort((a, b) => a - b), [1, 2, 2, 3, 99], "budama yalnız kendi türünde son 3'ü tutar");
  assert.equal(kept[0].env_count, 99, "en yeni önce");
  const fetched = await snapshotStore.get(A, dA, kept.find((r) => r.env_count === 3).id);
  assert.deepEqual(JSON.parse(decrypt(fetched.payload_enc, `project-config:${dA}`)), { i: 3 });
  assert.equal(await snapshotStore.get(A, dB, kept[0].id), null, "başka dağıtım kimliğiyle okunamaz");
  assert.equal(await snapshotStore.get(B, dA, kept[0].id), null, "başka kullanıcı okuyamaz");
  assert.equal((await volumeStore.requests(A, dA)).length, 1);
  assert.equal((await volumeStore.list(uuidB)).length, 2);

  // Zamanlanmış tur hedefi: B'nin hiç anlık görüntüsü yok → hedef; A'nınki yeni → hedef değil.
  const targets = (await sql`SELECT * FROM project_backup_targets(20)`).map((r) => r.id);
  assert.ok(targets.includes(dB) && !targets.includes(dA));

  // Yönetici görünümü: A için son tarihteki 2 volume (150 bayt), 1 anlık görüntü, 1 açık istek.
  const overview = await sql`SELECT * FROM admin_backup_overview()`;
  const rowA = overview.find((r) => r.user_id === A);
  assert.equal(rowA.volumes, 2);
  assert.equal(Number(rowA.volume_bytes), 150);
  assert.equal(rowA.volume_last_stamp, stamps[1]);
  assert.equal(rowA.config_snapshots, 5);
  assert.equal(rowA.open_restore_requests, 1);
  assert.equal(Number(overview.find((r) => r.user_id === B).volume_bytes), 7);
  console.log("project-backups integration: OK");
} finally {
  await owner`DELETE FROM volume_backups WHERE stamp = ANY(${stamps})`;
  if (ids.length) await owner`DELETE FROM project_config_snapshots WHERE user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM volume_restore_requests WHERE user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM deployments WHERE user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM services WHERE user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM users WHERE id = ANY(${ids})`;
  await owner.end(); await sql.end();
  (await import("../config/redis.js")).default.disconnect?.();
}

import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Yalnız tek kullanımlık yerel veritabanı (bkz. CLAUDE.md); migration 153 uygulanmış olmalı.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw Error("Disposable local database required");

const { default: sql } = await import("../config/db.js");
const { notifyProjectLive } = await import("./project-live-notification.js");

const owner = postgres({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_OWNER || "tiramisu",
  password: process.env.DB_OWNER_PASSWORD, database: process.env.DB_NAME,
});
const tag = crypto.randomUUID().slice(0, 8);
const users = [];
const sent = [];
const send = async (options) => { sent.push(options); };
const quiet = { warn: () => {} };
const notify = (id, env = {}) => notifyProjectLive(id, { db: sql, send, env, logger: quiet, buildDurationMs: 42000 });

try {
  const makeUser = async (name, role = "user") => {
    const [user] = await owner`
      INSERT INTO users (email, password, role, status, email_verified, name, surname)
      VALUES (${`live-${name}-${tag}@example.test`}, 'fixture', ${role}, 'ACTIVE', true, 'Ayşe', 'Yılmaz') RETURNING id`;
    users.push(user.id);
    return user.id;
  };
  const makeProject = async (userId, name, extra = {}) => {
    const [service] = await owner`
      INSERT INTO services (user_id, plan_id, label, status, billing_cycle, unit_price, currency, cpu_limit, memory_mb, disk_gb, app_quota)
      VALUES (${userId}, 'container-pro', ${name}, 'ACTIVE', 'MONTHLY', 0, 'TRY', 1, 512, 10, 3) RETURNING id`;
    const [dep] = await owner`
      INSERT INTO deployments (user_id, service_id, name, repo_url, branch, build_pack, port, status, domain, custom_domain)
      VALUES (${userId}, ${service.id}, ${name}, 'https://github.com/acme/site', 'main', 'nixpacks', 3000, ${extra.status ?? "BUILDING"},
              ${`https://${name}-${tag}.apps.example.test`}, ${extra.custom ?? null}) RETURNING id`;
    return dep.id;
  };

  const alice = await makeUser("alice");
  const first = await makeProject(alice, "birinci");
  const second = await makeProject(alice, "ikinci", { custom: `ikinci-${tag}.example.test` });

  // İlk proje: FIRST_LIVE; tekrar çağrı ve yeniden dağıtım: sessiz.
  assert.deepEqual(await notify(first), { sent: true, event: "FIRST_LIVE" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].user.email, `live-alice-${tag}@example.test`);
  assert.equal(sent[0].user.name, "Ayşe Yılmaz");
  assert.ok(sent[0].user.plan, "plan adı dolu");
  assert.equal(sent[0].project.build_pack, "nixpacks");
  assert.equal(sent[0].buildDurationMs, 42000);
  assert.equal((await notify(first)).reason, "not-claimed");
  assert.equal(sent.length, 1);

  // İkinci yeni proje: PROJECT_LIVE, özel alan adı taşınır.
  assert.deepEqual(await notify(second), { sent: true, event: "PROJECT_LIVE" });
  assert.equal(sent[1].project.custom_domain, `ikinci-${tag}.example.test`);
  assert.equal((await notify(second)).reason, "not-claimed");

  // Eşzamanlı iki yeni proje: tam olarak bir "ilk".
  const bob = await makeUser("bob");
  const [b1, b2] = [await makeProject(bob, "b1"), await makeProject(bob, "b2")];
  const results = await Promise.all([notify(b1), notify(b2)]);
  assert.deepEqual(results.map((r) => r.event).sort(), ["FIRST_LIVE", "PROJECT_LIVE"]);

  // Yönetici hesabı dışlanır ve satır yazılmaz.
  const admin = await makeUser("admin", "admin");
  const adminProject = await makeProject(admin, "platform");
  assert.equal((await notify(adminProject)).reason, "not-claimed");
  const [{ count }] = await owner`SELECT count(*)::int AS count FROM project_live_notifications WHERE deployment_id = ${adminProject}`;
  assert.equal(count, 0);

  // Anahtar kapalı: olay kaydedilir, e-posta gitmez, sonradan açılınca tekrar gelmez.
  const carol = await makeUser("carol");
  const c1 = await makeProject(carol, "c1");
  const before = sent.length;
  assert.equal((await notify(c1, { ADMIN_NOTIFY_PROJECT_LIVE: "false" })).reason, "disabled");
  assert.equal((await notify(c1)).reason, "not-claimed");
  assert.equal(sent.length, before);

  // Uygulama rolü tabloya doğrudan erişemez; işlev yalnız sunucu bağlamında çalışır.
  await assert.rejects(() => sql`SELECT * FROM project_live_notifications`);
  await assert.rejects(() => sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${alice}, true)`;
    await tx`SELECT * FROM claim_project_live_notification(${first})`;
  }), /PROJECT_LIVE_NOTIFICATION_SERVER_ONLY/);

  // Sahte SMTP hatası olayı tüketir ama fırlatmaz (en fazla bir e-posta).
  const dave = await makeUser("dave");
  const d1 = await makeProject(dave, "d1");
  const failed = await notifyProjectLive(d1, { db: sql, send: async () => { throw Error("SMTP down"); }, env: {}, logger: quiet });
  assert.deepEqual(failed, { sent: false, reason: "error" });
  console.log("PASS: gerçek PostgreSQL: ilk/yeni proje, dedupe, eşzamanlılık, yönetici dışlama, anahtar, rol sınırı, hata yalıtımı");
} finally {
  if (users.length) await owner`DELETE FROM users WHERE id = ANY(${users})`;
  await owner.end();
  await sql.end();
}

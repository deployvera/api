import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const ids = [];
const tag = crypto.randomUUID().slice(0, 8);
async function mk(label, { email, role = "user", status = "ACTIVE", verified = true, price = 0, svcStatus = "ACTIVE", live = 0, builds = 0, custom = false, seenDays = 0, cc = "DE" } = {}) {
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,signup_country_code,last_seen_at,last_active_at)
    VALUES(${email ?? `${label}-${tag}@acme-${tag}.dev`},'x',${label},${role},${status},${verified},${cc},now()-make_interval(days=>${seenDays}),now()-make_interval(days=>${seenDays})) RETURNING id`;
  ids.push(u.id);
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb) VALUES(${u.id},${price > 0 ? "container-basic" : "container-free"},${svcStatus},${price},1,512) RETURNING id`;
  for (let i = 0; i < live; i++) {
    await owner`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status,custom_domain) VALUES(${s.id},${u.id},${`${label}-app${i}`},'https://github.com/x/y','main',3000,'LIVE',${custom && i === 0 ? `${label}-${tag}.example-cust.dev` : null})`;
  }
  const [d] = await owner`SELECT id FROM deployments WHERE user_id=${u.id} LIMIT 1`;
  if (d) for (let i = 0; i < builds; i++) await owner`INSERT INTO deployment_events(deployment_id,user_id,action,status) VALUES(${d.id},${u.id},'DEPLOY','FINISHED')`;
  return u.id;
}
try {
  const admin = await mk("adm", { role: "admin" });
  const top = await mk("top", { live: 1, builds: 10, custom: true });
  const mid = await mk("mid", { live: 1, builds: 1, seenDays: 6 });
  const paid = await mk("paid", { live: 1, builds: 5, price: 190 });
  await mk("unver", { live: 1, builds: 9, verified: false });
  await mk("susp", { live: 1, builds: 9, svcStatus: "SUSPENDED" });
  await mk("banned", { live: 1, builds: 9, status: "BANNED" });
  await mk("inhouse", { live: 1, builds: 9, email: `x-${tag}@example.com` });
  await mk("tester", { live: 1, builds: 9, email: `test-${tag}@acme.dev` });
  const abused = await mk("abused", { live: 1, builds: 9 });
  await owner`INSERT INTO abuse_signal_events(kind,rule_code,level,user_id) VALUES('RUNTIME','ABUSE_SCAN_TOOL_USE','warn',${abused})`;
  const idle = await mk("idle", { live: 0, builds: 0, seenDays: 60 });

  // Yetkisiz: yönetici olmayan çağıran reddedilir; uygulama rolü çekirdeğe ve tablolara erişemez.
  await assert.rejects(app`SELECT * FROM admin_active_customers(${top}::uuid, 14, 25, false)`, /administrator required/);
  await assert.rejects(app`SELECT * FROM active_customers_core(14, 25, false)`, /permission denied/);
  await assert.rejects(app`SELECT count(*) FROM abuse_signal_events`, /permission denied/);

  const rows = await app`SELECT * FROM admin_active_customers(${admin}::uuid, 14, 100, false)`;
  const mine = rows.filter((r) => ids.includes(r.user_id)).map((r) => r.user_id);
  assert.deepEqual(mine, [top, mid], "yalnız ücretsiz, doğrulanmış, temiz, aktif hesaplar; skora göre sıralı");
  assert.ok(rows.find((r) => r.user_id === top).score > rows.find((r) => r.user_id === mid).score);
  assert.ok(rows.every((r) => r.score >= 0 && r.score <= 100));
  const t = rows.find((r) => r.user_id === top);
  assert.equal(t.has_custom_domain, true);
  assert.equal(t.limit_pressure, "LIMIT");
  assert.equal(t.recent_builds, 10);
  assert.equal(t.country_code, "DE");
  assert.equal(t.is_paid, false);
  assert.ok(!mine.includes(idle) && !mine.includes(paid));

  const withPaid = await app`SELECT * FROM admin_active_customers(${admin}::uuid, 14, 100, true)`;
  const p = withPaid.find((r) => r.user_id === paid);
  assert.ok(p && p.is_paid === true, "ücretliler yalnız bayrakla ve işaretli döner");
  console.log("PASS: active customers function (hosting_app role): exclusions, score order, flags, grants");
} finally {
  for (const id of ids) await owner`DELETE FROM abuse_signal_events WHERE user_id=${id}`;
  for (const id of ids) await owner`DELETE FROM users WHERE id=${id}`;
  await owner.end(); await app.end();
}

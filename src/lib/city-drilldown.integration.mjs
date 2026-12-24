import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const ids = [];
const tag = crypto.randomUUID().slice(0, 8);
const city = `Testcity-${tag}`;
async function mk(label, { role = "user", cc = "DE", ct = city, price = 0, verified = true, live = 0 } = {}) {
  const [u] = await owner`INSERT INTO users(email,password,name,surname,role,status,email_verified,signup_country_code,signup_city)
    VALUES(${`${label}-${tag}@acme-${tag}.dev`},'x',${label},'Surname',${role},'ACTIVE',${verified},${cc},${ct}) RETURNING id`;
  ids.push(u.id);
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb) VALUES(${u.id},${price > 0 ? "container-basic" : "container-free"},'ACTIVE',${price},1,512) RETURNING id`;
  for (let i = 0; i < live; i++) await owner`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status) VALUES(${s.id},${u.id},${`${label}-app${i}`},'https://github.com/x/y','main',3000,'LIVE')`;
  return u.id;
}
try {
  const admin = await mk("adm", { role: "admin" });
  const free = await mk("freeuser", { live: 1 });
  const paid = await mk("paiduser", { price: 190 });
  await mk("unverified", { verified: false });
  await mk("othercity", { ct: `Other-${tag}` });
  await mk("othercountry", { cc: "FR" });
  for (let i = 0; i < 24; i++) await mk(`bulk${i}`);

  await assert.rejects(app`SELECT admin_city_drilldown(${free}::uuid, 'DE', ${city}, 30)`, /administrator required/);
  await assert.rejects(app`SELECT count(*) FROM abuse_signal_events`, /permission denied/);
  await assert.rejects(app`SELECT admin_city_drilldown(${admin}::uuid, '', ${city}, 30)`, /country and city required/);

  const [{ r }] = await app`SELECT admin_city_drilldown(${admin}::uuid, 'de', ${city}, 30) AS r`;
  assert.equal(r.countryCode, "DE");
  assert.equal(r.registrations, 26, "yalnız bu ülke+şehir, doğrulanmış, yönetici hariç");
  assert.equal(r.plans.paid, 1);
  assert.equal(r.plans.free, 25);
  assert.equal(r.people.length, 20, "kişi listesi 20 ile sınırlı");
  assert.equal(r.recentRegistrations, 26);
  assert.ok(r.dailyRegistrations.length >= 30 && r.dailyRegistrations.reduce((a, d) => a + d.count, 0) === 26);
  assert.ok(r.firstRegisteredAt && r.lastRegisteredAt);
  assert.ok(r.people.every((p) => /^.\*\*\*@acme-.+\.dev$/.test(p.maskedEmail) && !p.maskedEmail.includes("-" + tag + "@")), "e-posta maskeli");
  assert.ok(r.people.every((p) => p.userId && p.registeredAt && "liveProjects" in p && "isPaid" in p));
  assert.ok(!JSON.stringify(r).includes(`@acme-${tag}.dev`.replace("@", "@")) || JSON.stringify(r).includes("***@"), "ham e-posta yok");
  assert.ok(!JSON.stringify(r).match(new RegExp(`[a-z0-9]+-${tag}@`)), "ham yerel kısım sızmaz");
  const f = (await app`SELECT admin_city_drilldown(${admin}::uuid, 'DE', ${city}, 30) AS r`)[0].r;
  assert.ok(f.activeServices >= 26);
  const [{ r: empty }] = await app`SELECT admin_city_drilldown(${admin}::uuid, 'DE', ${"Nowhere-" + tag}, 30) AS r`;
  assert.equal(empty.registrations, 0);
  assert.deepEqual(empty.people, []);
  void paid;
  console.log("PASS: city drilldown (hosting_app role): isolation, masking, 20 cap, plan split, grants");
} finally {
  for (const id of ids) await owner`DELETE FROM users WHERE id=${id}`;
  await owner.end(); await app.end();
}

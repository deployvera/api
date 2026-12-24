import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
// Gerçek PostgreSQL'e karşı (db/220): talep tekilliği (kullanıcı x ISO hafta), izin kapıları, ziyaretçi/deploy sayıları,
// "ilk ziyaretçi" yalnız bir kez, yalnız-sunucu koruması ve tablo erişimi.
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER ?? env.DB_OWNER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const ids = [];
const WEEK = "2099-W10";

async function makeUser(label, { plan = "container-free", app: withApp = true } = {}) {
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified)
    VALUES(${`${label}-${tag}@${label}-${tag}.dev`},'x',${label},'user','ACTIVE',true) RETURNING id`;
  ids.push(u.id);
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb) VALUES(${u.id},${plan},'ACTIVE',0,1,512) RETURNING id`;
  let dep = null;
  if (withApp) {
    const uuid = `wd-${tag}-${label}`;
    [dep] = await owner`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status,domain,coolify_app_uuid)
      VALUES(${s.id},${u.id},${`${label}-app`},'https://github.com/x/y','main',3000,'LIVE',${`${label}-${tag}.nimbusapp.com`},${uuid}) RETURNING id, coolify_app_uuid`;
  }
  return { id: u.id, dep };
}
const traffic = (uuid, dayOffset, ip, ok = 3, fail = 0) => owner`
  INSERT INTO deployment_traffic_ips(coolify_app_uuid, day, ip, request_count, status_2xx, status_4xx)
  VALUES(${uuid}, CURRENT_DATE - ${dayOffset}::int, ${ip}, ${ok + fail}, ${ok}, ${fail})`;

try {
  // 1) Boş çağrılar hatasız çalışır.
  await app`SELECT * FROM claim_weekly_app_digests(${WEEK}, 0)`;

  const a = await makeUser("act");
  await traffic(a.dep.coolify_app_uuid, 1, "198.51.100.1");
  await traffic(a.dep.coolify_app_uuid, 2, "198.51.100.2");
  await traffic(a.dep.coolify_app_uuid, 3, "198.51.100.2");       // aynı IP başka gün: tek ziyaretçi
  await traffic(a.dep.coolify_app_uuid, 4, "198.51.100.9", 0, 5); // yalnız 4xx: ziyaretçi sayılmaz
  await traffic(a.dep.coolify_app_uuid, 9, "198.51.100.3");       // önceki hafta
  await owner`INSERT INTO deployment_events(deployment_id,user_id,action,status) VALUES(${a.dep.id},${a.id},'DEPLOY','FINISHED'),(${a.dep.id},${a.id},'DEPLOY','FAILED')`;

  const paid = await makeUser("paid", { plan: "container-basic" });
  const noApp = await makeUser("noapp", { app: false });
  const optOut = await makeUser("optout");
  await owner`INSERT INTO newsletter_opt_outs(email) SELECT lower(email) FROM users WHERE id = ${optOut.id}`;
  const suppressed = await makeUser("supp");
  await owner`INSERT INTO auth_mail_suppressions(email_hash, reason) SELECT encode(sha256(convert_to(lower(btrim(email)), 'UTF8')), 'hex'), 'HARD_BOUNCE' FROM users WHERE id = ${suppressed.id} ON CONFLICT DO NOTHING`;

  // 2) Talep: yalnız uygun hesaplar; LIVE projesiz, abonelikten çıkmış, bastırılmış hesap yok.
  const mine = new Set([a.id, paid.id, noApp.id, optOut.id, suppressed.id]);
  const claimed = [];
  for (;;) {
    const batch = await app`SELECT * FROM claim_weekly_app_digests(${WEEK}, 50)`;
    if (!batch.length) break;
    claimed.push(...batch);
  }
  const got = new Map(claimed.filter((r) => mine.has(r.recipient_id)).map((r) => [r.recipient_id, r]));
  assert.ok(got.has(a.id), "etkin ücretsiz hesap alınır");
  assert.equal(got.get(a.id).on_free_plan, true);
  assert.equal(got.get(paid.id)?.on_free_plan, false);
  assert.ok(!got.has(noApp.id), "LIVE projesi olmayan hesap alınmaz");
  assert.ok(!got.has(optOut.id), "abonelikten çıkan hesap alınmaz");
  assert.ok(!got.has(suppressed.id), "bastırılmış adres alınmaz");

  // 3) Aynı hafta ikinci talepte aynı hesap yok; başka haftada yeniden uygun.
  assert.equal((await app`SELECT * FROM claim_weekly_app_digests(${WEEK}, 50)`).filter((r) => r.recipient_id === a.id).length, 0);
  assert.ok((await app`SELECT * FROM claim_weekly_app_digests(${"2099-W11"}, 50)`).some((r) => r.recipient_id === a.id));

  // 4) Sayılar.
  const [d] = await app`SELECT * FROM weekly_app_digest_data(${a.id}::uuid)`;
  assert.equal(d.visitors_this, 2, "2xx/3xx alan benzersiz IP; yalnız 4xx olan sayılmaz");
  assert.equal(d.visitors_prev, 1);
  assert.equal(d.deploys_this, 1, "yalnız başarılı deploy");
  assert.equal(d.live_domain, `act-${tag}.nimbusapp.com`);
  assert.equal(d.first_visitors, false, "önceki hafta da ziyaretçi vardı");

  // 5) İlk ziyaretçi: geçmişi olmayan proje bir kez; SENT yazıldıktan sonra bir daha değil.
  const f = await makeUser("first");
  await traffic(f.dep.coolify_app_uuid, 1, "203.0.113.5");
  let [fd] = await app`SELECT * FROM weekly_app_digest_data(${f.id}::uuid)`;
  assert.equal(fd.first_visitors, true);
  await app`SELECT record_weekly_app_digest_result(${f.id}::uuid, ${"2099-W12"}, 'FAILED', ${[f.dep.id]}::uuid[])`;
  [fd] = await app`SELECT * FROM weekly_app_digest_data(${f.id}::uuid)`;
  assert.equal(fd.first_visitors, true, "gönderilmediyse ilk ziyaretçi hakkı korunur");
  await app`SELECT record_weekly_app_digest_result(${f.id}::uuid, ${"2099-W12"}, 'SENT', ${[f.dep.id]}::uuid[])`;
  [fd] = await app`SELECT * FROM weekly_app_digest_data(${f.id}::uuid)`;
  assert.equal(fd.first_visitors, false);

  // 6) Yalnız sunucu: kullanıcı bağlamında çağrı reddedilir; uygulama rolü tabloları doğrudan okuyamaz.
  await assert.rejects(app.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${a.id}, true)`;
    await tx`SELECT * FROM claim_weekly_app_digests(${WEEK}, 1)`;
  }), /WEEKLY_DIGEST_SERVER_ONLY/);
  await assert.rejects(app`SELECT * FROM weekly_app_digests LIMIT 1`, /permission denied/);
  await assert.rejects(app`SELECT * FROM weekly_digest_first_visitors LIMIT 1`, /permission denied/);
  await assert.rejects(app`SELECT * FROM claim_weekly_app_digests(${"bad"}, 1)`, /WEEKLY_DIGEST_BAD_WEEK/);

  console.log("✓ weekly app digest SQL: claim idempotency per ISO week, consent gates, counts, first-visitors once, server-only + RLS");
} finally {
  if (ids.length) {
    await owner`DELETE FROM newsletter_opt_outs WHERE email IN (SELECT lower(email) FROM users WHERE id = ANY(${ids}::uuid[]))`;
    await owner`DELETE FROM auth_mail_suppressions WHERE email_hash IN (SELECT encode(sha256(convert_to(lower(btrim(email)), 'UTF8')), 'hex') FROM users WHERE id = ANY(${ids}::uuid[]))`;
    await owner`DELETE FROM deployment_traffic_ips WHERE coolify_app_uuid LIKE ${`wd-${tag}-%`}`;
    await owner`DELETE FROM weekly_digest_first_visitors WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM weekly_app_digests WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM deployment_events WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM deployments WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM services WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
  }
  await owner.end();
  await app.end();
}

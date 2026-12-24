import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
// Gerçek PostgreSQL'e karşı: upsell talep fonksiyonları PL/pgSQL'dir; "column reference is ambiguous" gibi hatalar
// yalnız çalışma anında (hatta 0 satırda bile) ortaya çıkar. Bu test her talep fonksiyonunu uygulama rolüyle çağırır.
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER ?? env.DB_OWNER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const ids = [];

async function freeUser(label, ageDays) {
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,created_at)
    VALUES(${`${label}-${tag}@${label}-${tag}.dev`},'x',${label},'user','ACTIVE',true,NOW() - make_interval(days => ${ageDays})) RETURNING id`;
  ids.push(u.id);
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb) VALUES(${u.id},'container-free','ACTIVE',0,1,512) RETURNING id`;
  await owner`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status) VALUES(${s.id},${u.id},${`${label}-app`},'https://github.com/x/y','main',3000,'LIVE')`;
  return u.id;
}

try {
  // 1) Her talep fonksiyonu hatasız çalışır (veri olmasa da).
  await app`SELECT * FROM claim_freemium_upsells(1)`;
  await app`SELECT * FROM claim_first_deploy_review_mails(0)`;
  await app`SELECT * FROM claim_referral_invite_prompts(0)`;

  // Önceki testlerden kalan uygun hesapları tüketip temiz başla.
  while ((await app`SELECT * FROM claim_freemium_upsells(50)`).length) { /* boşalt */ }

  // 2) Uygun hesaplar: 10 gün -> day7, 25 gün -> day21; çok eski (200 gün) hesap geri dönüş e-postası almaz (db/217 koruması);
  //    3 günlük hesap henüz erken.
  const d10 = await freeUser("d10", 10);
  const d25 = await freeUser("d25", 25);
  await freeUser("d200", 200);
  await freeUser("d3", 3);
  const got = await app`SELECT * FROM claim_freemium_upsells(50)`;
  const byId = new Map(got.map((r) => [r.recipient_id, r.stage]));
  assert.equal(byId.get(d10), "day7_custom_domain");
  assert.equal(byId.get(d25), "day21_growth");
  assert.equal(got.length, 2, "yalnız d10 ve d25 uygun; çok eski ve çok yeni hesap yok");

  // 3) Aynı hesaba ikinci kez aynı aşama verilmez (21+ günlük hesap bir sonraki turda day7 aşamasına düşer, mevcut tasarım); sonuç kaydı çalışır.
  const second = await app`SELECT * FROM claim_freemium_upsells(50)`;
  assert.deepEqual(second.map((r) => [r.recipient_id, r.stage]), [[d25, "day7_custom_domain"]]);
  assert.equal((await app`SELECT * FROM claim_freemium_upsells(50)`).length, 0);
  await app`SELECT record_freemium_upsell_result(${d10}, 'day7_custom_domain', 'SENT')`;
  const [row] = await owner`SELECT outcome FROM freemium_upsell_emails WHERE user_id = ${d10} AND stage = 'day7_custom_domain'`;
  assert.equal(row.outcome, "SENT");

  // 4) Limit: tek çağrıda en çok p_limit satır.
  for (let i = 0; i < 4; i++) await freeUser(`cap${i}`, 12);
  assert.equal((await app`SELECT * FROM claim_freemium_upsells(3)`).length, 3);
  assert.equal((await app`SELECT * FROM claim_freemium_upsells(3)`).length, 1);

  // 5) Büyüme raporunun çekirdeği (db/218) uygulama rolü olmadan sahip rolüyle hatasız döner.
  await owner`SELECT count(*) FROM analytics_visitor_classes(NOW() - INTERVAL '30 days')`;

  console.log("✓ freemium upsell claim functions run against real PostgreSQL (no ambiguous columns, 60-day window, per-call cap)");
} finally {
  if (ids.length) {
    await owner`DELETE FROM freemium_upsell_emails WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM deployments WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM services WHERE user_id = ANY(${ids}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
  }
  await owner.end();
  await app.end();
}

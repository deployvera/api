import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
// Gerçek PostgreSQL'e karşı (db/219): talep fonksiyonu PL/pgSQL'dir; "ambiguous column" gibi hatalar yalnız çalışma anında çıkar.
// Uygulama rolüyle çağrılır; yalnız NODE_ENV=test ve loopback veritabanında çalışır.
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER ?? env.DB_OWNER, password: env.DB_OWNER_PASSWORD });
const app = postgres({ ...common, username: env.DB_USER, password: env.DB_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const userIds = [];
const hash = (email) => crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

async function seed(label, {
  endsInHours = 84, trial = true, plan = "container-basic", deployments = 1, verified = true, status = "ACTIVE",
  adopted = false, optOut = false, bounced = false, currency = "TRY", lang = "tr",
} = {}) {
  const email = `${label}-${tag}@${label}-${tag}.dev`;
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,preferred_language)
    VALUES(${email},'x',${`Ada ${label}`},'user',${status},${verified},${lang}) RETURNING id`;
  userIds.push(u.id);
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb,is_trial,currency,period_ends_at,started_at)
    VALUES(${u.id},${plan},'ACTIVE',199,3,1024,${trial},${currency},NOW() + make_interval(hours => ${endsInHours}),NOW() - INTERVAL '10 days') RETURNING id`;
  const deps = [];
  for (let i = 0; i < deployments; i++) {
    const [d] = await owner`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status,domain,adopted)
      VALUES(${s.id},${u.id},${`${label}-app${i}`},'https://github.com/x/y','main',3000,'LIVE',${`${label}-app${i}.apps.test`},${adopted}) RETURNING id`;
    deps.push(d.id);
  }
  if (optOut) await owner`INSERT INTO newsletter_opt_outs(email) VALUES(${email.toLowerCase()})`;
  if (bounced) await owner`INSERT INTO auth_mail_suppressions(email_hash, reason) VALUES(${hash(email)}, 'HARD_BOUNCE')`;
  return { userId: u.id, serviceId: s.id, deps, email };
}

try {
  // 1) Fonksiyonlar hatasız çalışır (veri olmasa da); önceki testlerden kalanı tüket.
  await app`SELECT * FROM trial_end_value_summary(gen_random_uuid())`;
  while ((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length) { /* boşalt */ }

  // 2) Uygun: bitişe ~3,5 gün -> days4. Ziyaret etmeyen/uygun olmayanlar hiç gelmez.
  const ok = await seed("ok", { endsInHours: 84, deployments: 2 });
  await seed("far", { endsInHours: 24 * 6 });                       // 4 günden uzak
  await seed("paid", { trial: false });                              // ödenmiş/ücretli
  await seed("free", { plan: "container-free" });                    // ücretsiz plan
  await seed("nodep", { deployments: 0 });                           // uygulaması yok
  await seed("adopted", { adopted: true });                          // yalnız içe aktarılmış
  await seed("unver", { verified: false });
  await seed("susp", { status: "SUSPENDED" });
  await seed("optout", { optOut: true });
  await seed("bounce", { bounced: true });
  await seed("ended", { endsInHours: -2 });                          // süre geçmiş: askıya alma yolu, mail yok
  const first = await app`SELECT * FROM claim_trial_end_value_mails(50)`;
  assert.deepEqual(first.map((r) => [r.out_service_id, r.out_stage]), [[ok.serviceId, "days4"]]);
  assert.equal(first[0].out_user_id, ok.userId);
  assert.equal(first[0].out_email, ok.email);
  assert.equal(first[0].out_language, "tr");
  assert.equal(first[0].out_currency, "TRY");
  assert.equal(first[0].out_invoice_id, null, "henüz yenileme faturası yok");

  // 3) Aynı aşama ikinci kez verilmez (CLAIMED satırı).
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 0);
  await app`SELECT record_trial_end_value_result(${ok.serviceId}::uuid, 'days4', 'SENT')`;
  const [sent] = await owner`SELECT outcome, sent_at FROM trial_end_value_mails WHERE service_id = ${ok.serviceId} AND stage = 'days4'`;
  assert.equal(sent.outcome, "SENT");
  assert.ok(sent.sent_at);
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 0, "SENT sonrası yeniden gelmez");

  // 4) Bitişe 24 saatten az kalınca days1 gelir; yenileme faturası varsa kimliği döner.
  await owner`UPDATE services SET period_ends_at = NOW() + INTERVAL '20 hours' WHERE id = ${ok.serviceId}`;
  const [inv] = await owner`SELECT * FROM invoice_create_for_service(${ok.serviceId}, 'Starter renewal', 199, 20, 1, (SELECT period_ends_at FROM services WHERE id = ${ok.serviceId}), NOW() + INTERVAL '30 days')`;
  const day1 = await app`SELECT * FROM claim_trial_end_value_mails(50)`;
  assert.deepEqual(day1.map((r) => [r.out_service_id, r.out_stage]), [[ok.serviceId, "days1"]]);
  assert.equal(day1[0].out_invoice_id, inv.id, "ödeme bağlantısı için ödenmemiş yenileme faturası");
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 0);

  // 5) Başarısız gönderim: 6 saat dolmadan yeniden denenmez, sonra en çok 3 kez; SENT hiç tekrarlanmaz.
  const retry = await seed("retry", { endsInHours: 70 });
  const c1 = await app`SELECT * FROM claim_trial_end_value_mails(50)`;
  assert.deepEqual(c1.map((r) => r.out_service_id), [retry.serviceId]);
  await app`SELECT record_trial_end_value_result(${retry.serviceId}::uuid, 'days4', 'FAILED')`;
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 0, "6 saat dolmadan yeniden denenmez");
  await owner`UPDATE trial_end_value_mails SET last_attempt_at = NOW() - INTERVAL '7 hours' WHERE service_id = ${retry.serviceId}`;
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 1, "6 saat sonra ikinci deneme");
  await app`SELECT record_trial_end_value_result(${retry.serviceId}::uuid, 'days4', 'FAILED')`;
  await owner`UPDATE trial_end_value_mails SET last_attempt_at = NOW() - INTERVAL '7 hours' WHERE service_id = ${retry.serviceId}`;
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 1, "üçüncü deneme");
  await app`SELECT record_trial_end_value_result(${retry.serviceId}::uuid, 'days4', 'FAILED')`;
  await owner`UPDATE trial_end_value_mails SET last_attempt_at = NOW() - INTERVAL '7 hours' WHERE service_id = ${retry.serviceId}`;
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(50)`).length, 0, "3 denemeden sonra vazgeçilir");
  const [att] = await owner`SELECT attempts FROM trial_end_value_mails WHERE service_id = ${retry.serviceId}`;
  assert.equal(att.attempts, 3);

  // 6) Tur başına sınır.
  for (let i = 0; i < 4; i++) await seed(`cap${i}`, { endsInHours: 60 });
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(3)`).length, 3);
  assert.equal((await app`SELECT * FROM claim_trial_end_value_mails(3)`).length, 1);

  // 7) Değer özeti: uygulamalar, yalnız FINISHED DEPLOY olayları sayılır; içe aktarılmışlar hariç.
  await owner`INSERT INTO deployment_events(deployment_id,user_id,action,status) VALUES
    (${ok.deps[0]},${ok.userId},'DEPLOY','FINISHED'),(${ok.deps[0]},${ok.userId},'DEPLOY','FINISHED'),
    (${ok.deps[0]},${ok.userId},'DEPLOY','FAILED'),(${ok.deps[0]},${ok.userId},'RESTART','FINISHED'),
    (${ok.deps[1]},${ok.userId},'DEPLOY','FINISHED')`;
  const summary = await app`SELECT * FROM trial_end_value_summary(${ok.serviceId}::uuid)`;
  assert.equal(summary.length, 2);
  assert.equal(Number(summary[0].total_apps), 2);
  assert.deepEqual(summary.map((r) => Number(r.app_deploys)).sort(), [1, 2]);
  assert.ok(summary.every((r) => r.app_domain?.endsWith(".apps.test") && r.app_exposure === "PUBLIC"));

  // 8) Erişim: uygulama rolü tabloyu doğrudan okuyamaz; kullanıcı bağlamında fonksiyonlar reddedilir.
  await assert.rejects(app`SELECT * FROM trial_end_value_mails`, /permission denied/i);
  await assert.rejects(
    app.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${ok.userId}, true)`;
      await tx`SELECT * FROM claim_trial_end_value_mails(1)`;
    }),
    /TRIAL_END_VALUE_SERVER_ONLY/,
  );

  console.log("✓ trial end value claim functions run against real PostgreSQL (stages, dedupe, retry cap, eligibility, summary, access)");
} finally {
  if (userIds.length) {
    await owner`DELETE FROM newsletter_opt_outs WHERE email LIKE ${`%-${tag}@%`}`;
    await owner`DELETE FROM auth_mail_suppressions WHERE email_hash IN (
      SELECT encode(sha256(convert_to(lower(btrim(email)), 'UTF8')), 'hex') FROM users WHERE id = ANY(${userIds}::uuid[]))`;
    await owner`DELETE FROM trial_end_value_mails WHERE service_id IN (SELECT id FROM services WHERE user_id = ANY(${userIds}::uuid[]))`;
    await owner`DELETE FROM invoices WHERE user_id = ANY(${userIds}::uuid[])`;
    await owner`DELETE FROM deployment_events WHERE user_id = ANY(${userIds}::uuid[])`;
    await owner`DELETE FROM deployments WHERE user_id = ANY(${userIds}::uuid[])`;
    await owner`DELETE FROM services WHERE user_id = ANY(${userIds}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${userIds}::uuid[])`;
  }
  await owner.end();
  await app.end();
}

import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME, user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const { runBillingCycle } = await import("./billing-cron.js");
const redis = (await import("../config/redis.js")).default;
const userIds = [];
async function user(role = "user") {
  const [row] = await owner`INSERT INTO users(email,password,status,email_verified,role) VALUES(${`comp-${crypto.randomUUID()}@example.test`},'test-only','ACTIVE',true,${role}) RETURNING id`;
  userIds.push(row.id);
  return row.id;
}
const days = (from, to) => Math.round((+to - +from) / 86400000);
try {
  const admin = await user("admin");
  const customer = await user();

  // 1) Özel süre: 18 ay, 2 yıl; eski değerler çalışır; sınırlar reddedilir.
  const grant = (duration, amount = null) => sql`SELECT * FROM admin_grant_complimentary_service(${admin}, ${customer}, ${"container-basic"}, ${null}, ${duration}, ${amount})`.then((r) => r[0]);
  const months18 = await grant("MONTHS", 18);
  assert.ok(days(new Date(), months18.period_ends_at) >= 545 && days(new Date(), months18.period_ends_at) <= 550, "18 ay ≈ 548 gün");
  assert.equal(months18.billing_cycle, "MONTHLY");
  const years2 = await grant("YEARS", 2);
  assert.equal(years2.billing_cycle, "YEARLY");
  assert.ok(days(new Date(), years2.period_ends_at) >= 729);
  assert.equal((await grant("MONTH")).billing_cycle, "MONTHLY");
  assert.equal((await grant("YEAR")).billing_cycle, "YEARLY");
  assert.equal((await grant("LIFETIME")).period_ends_at, null);
  for (const [d, n] of [["MONTHS", 0], ["MONTHS", 37], ["YEARS", 4], ["YEARS", 0], ["MONTHS", null], ["MONTH", 3]]) {
    await assert.rejects(grant(d, n), /INVALID_GRANT_DURATION/, `${d}/${n}`);
  }
  await assert.rejects(sql`SELECT * FROM admin_grant_complimentary_service(${customer}, ${customer}, ${"container-basic"}, ${null}, ${"MONTHS"}, ${1})`, /ADMIN_REQUIRED/);
  console.log("✓ özel süre: 1-36 ay / 1-3 yıl, eski değerler korunur, sınırlar reddedilir");

  // 2) Geri alma: 30 güne kısaltır, uzatmaz, askıya almaz; ikinci çağrı aynı tarih; e-posta hakkı tek seferlik.
  const svc = years2;
  const revoked = (await sql`SELECT * FROM admin_revoke_complimentary_service(${admin}, ${svc.id})`)[0];
  assert.equal(revoked.status, "ACTIVE");
  assert.ok(days(new Date(), revoked.period_ends_at) >= 29 && days(new Date(), revoked.period_ends_at) <= 30);
  assert.equal(revoked.complimentary_revoked_by, admin);
  const again = (await sql`SELECT * FROM admin_revoke_complimentary_service(${admin}, ${svc.id})`)[0];
  assert.ok(+again.period_ends_at <= +revoked.period_ends_at, "ikinci geri alma tarihi uzatmaz");
  assert.equal(+again.complimentary_revoked_at, +revoked.complimentary_revoked_at, "ilk geri alma zamanı korunur");
  assert.equal((await sql`SELECT * FROM complimentary_revoke_claim_notice(${svc.id})`).length, 1, "ilk çağrı e-posta hakkını alır");
  assert.equal((await sql`SELECT * FROM complimentary_revoke_claim_notice(${svc.id})`).length, 0, "ikinci çağrı e-posta almaz");
  await sql`SELECT complimentary_revoke_release_notice(${svc.id})`;
  assert.equal((await sql`SELECT * FROM complimentary_revoke_claim_notice(${svc.id})`).length, 1, "gönderilemeyen e-posta yeniden denenebilir");
  await owner`UPDATE services SET period_ends_at = NOW() + interval '5 days' WHERE id = ${svc.id}`;
  const short = (await sql`SELECT * FROM admin_revoke_complimentary_service(${admin}, ${svc.id})`)[0];
  assert.ok(days(new Date(), short.period_ends_at) <= 5, "kısa kalan süre 30 güne uzatılmaz");
  await assert.rejects(sql`SELECT * FROM admin_revoke_complimentary_service(${customer}, ${svc.id})`, /ADMIN_REQUIRED/);
  const paid = (await owner`INSERT INTO services(user_id,plan_id,status,billing_cycle,unit_price,cpu_limit,memory_mb,disk_gb,app_quota,started_at,period_ends_at)
    VALUES(${customer},'container-basic','ACTIVE','MONTHLY',100,1,512,5,1,NOW(),NOW()+interval '10 days') RETURNING id`)[0];
  await assert.rejects(sql`SELECT * FROM admin_revoke_complimentary_service(${admin}, ${paid.id})`, /NOT_COMPLIMENTARY/);
  console.log("✓ geri alma: 30 gün, uzatmaz, askıya almaz, e-posta tek seferlik");

  // 3) Süre sonu: yeni fatura kesilir (ödenmemiş, katalog fiyatı), hizmet açık kalır; bir daha fatura kesilmez.
  const [plan] = await owner`SELECT monthly_price FROM plans WHERE id = 'container-basic'`;
  await owner`UPDATE services SET period_ends_at = NOW() - interval '2 hours' WHERE id = ${svc.id}`;
  const lifetime = await grant("LIFETIME");
  assert.equal((await sql`SELECT * FROM complimentary_services_to_convert()`).some((r) => r.id === lifetime.id), false, "süresiz hizmet çevrilmez");
  await runBillingCycle();
  await runBillingCycle();
  const [after] = await owner`SELECT * FROM services WHERE id = ${svc.id}`;
  assert.equal(after.is_complimentary_grant, false);
  assert.equal(after.status, "ACTIVE", "hemen askıya alınmaz");
  assert.ok(after.complimentary_converted_at);
  const invoices = await owner`SELECT * FROM invoices WHERE service_id = ${svc.id}`;
  assert.equal(invoices.length, 1, "tam bir fatura");
  assert.equal(invoices[0].status, "UNPAID", "otomatik tahsil yok");
  assert.ok(Number(invoices[0].subtotal) > 0 && Number(invoices[0].subtotal) === Number(after.unit_price));
  if (after.billing_cycle === "MONTHLY") assert.equal(Number(after.unit_price), Number(plan.monthly_price));
  assert.equal(+invoices[0].period_start, +after.period_ends_at, "fatura dönemi hizmet bitişiyle eşleşir");
  console.log("✓ süre sonu: ücretli aboneliğe çevrilir, ödenmemiş fatura, tekrar fatura yok");
  console.log("complimentary lifecycle integration: ok");
} finally {
  await owner`DELETE FROM payments WHERE user_id=ANY(${userIds}::uuid[])`;
  await owner`DELETE FROM invoices WHERE user_id=ANY(${userIds}::uuid[])`;
  await owner`DELETE FROM services WHERE user_id=ANY(${userIds}::uuid[])`;
  await owner`DELETE FROM users WHERE id=ANY(${userIds}::uuid[])`;
  await Promise.all([owner.end(), sql.end(), redis.quit()]);
}

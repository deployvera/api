import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Yalnız tek kullanımlık yerel veritabanı (bkz. CLAUDE.md); canlı registrar çağrısı yok.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw Error("Disposable local database required");

const registrarCalls = [];
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url);
  registrarCalls.push(pathname);
  const json = (body, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
  if (pathname.endsWith("/domains/bulk-search")) {
    return json({
      infos: JSON.parse(init.body).map(({ domainName }) => ({
        domainName, status: domainName.startsWith("taken") ? "notavailable" : "available",
      })),
    });
  }
  return json({}, 404);
};
process.env.DOMAIN_REGISTRAR = "dna";
process.env.DNA_RESELLER_ID = "test-reseller";
process.env.DNA_API_KEY = "test-key";

const { default: sql } = await import("../config/db.js");
const { encrypt } = await import("../config/crypto.js");
const domains = await import("./domain-registrations.js");

const owner = postgres({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_OWNER || "tiramisu",
  password: process.env.DB_OWNER_PASSWORD, database: process.env.DB_NAME,
});
const tag = crypto.randomUUID().slice(0, 8);
const label = `dv${tag}`;
const created = [];
try {
  const makeUser = async (role, name = role) => {
    const [user] = await owner`
      INSERT INTO users (email, password, role, status, email_verified, name, surname, city, country, zip, phone, address)
      VALUES (${`domains-${name}-${tag}@example.test`}, 'fixture', ${role}, 'ACTIVE', true, 'Ayşe', 'Yılmaz', 'İstanbul',
              'Türkiye', '34000', ${encrypt("0532 123 45 67", "users.phone")}, ${encrypt("Atatürk Cd. 1", "users.address")})
      RETURNING id`;
    created.push(user.id);
    return user.id;
  };
  const customer = await makeUser("user", "customer");
  const other = await makeUser("user", "other");
  const adminId = await makeUser("admin");
  await owner`DELETE FROM domain_tld_prices WHERE tld IN ('com', 'net')`;

  // Fiyatsız başlangıç: hiçbir şey satılmaz.
  const empty = await domains.registrarOverview(customer, "TRY");
  assert.equal(empty.available, true);
  assert.deepEqual(empty.tlds, []);
  await assert.rejects(
    () => domains.createDomainRegistration(customer, { domain: `${label}.com`, years: 1, currency: "TRY" }),
    { code: "DOMAIN_NOT_SOLD" },
  );

  // Yönetici fiyatı: yönetici olmayan reddedilir; tutar 2 ondalığa yuvarlanır.
  await assert.rejects(() => domains.adminSetDomainPrice(customer, "com", { currency: "TRY", registerPrice: 1, renewPrice: 1 }), { code: "ADMIN_REQUIRED" });
  const price = await domains.adminSetDomainPrice(adminId, "COM", { currency: "TRY", registerPrice: 350, renewPrice: 399, active: true });
  assert.equal(price.tld, "com");
  await domains.adminSetDomainPrice(adminId, "net", { currency: "USD", registerPrice: 12.345, renewPrice: 14 });

  const found = await domains.searchDomains(customer, label, "TRY");
  assert.deepEqual(found.results.map((r) => r.domain), [`${label}.com`], "yalnız TRY fiyatı olan uzantı aranır");
  assert.equal(found.results[0].available, true);
  assert.equal(found.results[0].price.register, 350);
  assert.equal((await domains.searchDomains(customer, `${label}.museum`, "TRY")).results[0].reason, "NOT_SOLD");

  // Sipariş: tutar yalnız fiyat tablosundan; fatura + kalem + makbuz tek işlemde.
  const acceptance = { version: "legal-test", documents: [{ slug: "terms-of-service" }] };
  const order = await domains.createDomainRegistration(
    customer, { domain: `${label.toUpperCase()}.com`, years: 2, currency: "TRY" }, { legalAcceptance: acceptance },
  );
  assert.equal(order.registration.status, "PENDING_PAYMENT");
  assert.equal(order.registration.total, 840);
  const [invoice] = await owner`SELECT * FROM invoices WHERE id = ${order.invoiceId}`;
  assert.equal(Number(invoice.subtotal), 700);
  assert.equal(invoice.service_id, null);
  assert.equal(invoice.status, "UNPAID");
  const lines = await owner`SELECT * FROM invoice_lines WHERE invoice_id = ${order.invoiceId}`;
  assert.equal(lines.length, 1);
  assert.equal(Number(lines[0].total), 700);
  const receipts = await owner`SELECT metadata FROM legal_acceptances WHERE user_id = ${customer}`;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].metadata.kind, "DOMAIN_REGISTRATION");

  await assert.rejects(() => domains.createDomainRegistration(customer, { domain: `${label}.com`, years: 1, currency: "TRY" }), { code: "DOMAIN_REGISTRATION_EXISTS" });
  await assert.rejects(() => domains.createDomainRegistration(customer, { domain: `taken${tag}.com`, years: 1, currency: "TRY" }), { code: "DOMAIN_NOT_AVAILABLE" });
  await assert.rejects(() => domains.createDomainRegistration(customer, { domain: `${label}.com`, years: 6, currency: "TRY" }), { code: "DOMAIN_INVALID" });
  // Hesap alan adı seçeneği: projeyle birlikte verilemez; makeDefault yalnız onunla; bayrak saklanır.
  await assert.rejects(() => domains.createDomainRegistration(customer, { domain: `acct${tag}.com`, years: 1, currency: "TRY", asAccountDomain: true, deploymentId: crypto.randomUUID() }), { code: "DOMAIN_TARGET_CONFLICT" });
  await assert.rejects(() => domains.createDomainRegistration(customer, { domain: `acct${tag}.com`, years: 1, currency: "TRY", makeDefault: true }), { code: "DOMAIN_INVALID" });
  await assert.rejects(() => domains.createDomainRegistration(customer, { domain: `acct${tag}.com`, years: 1, currency: "TRY", asAccountDomain: "yes" }), { code: "DOMAIN_INVALID" });
  const acctOrder = await domains.createDomainRegistration(
    customer, { domain: `acct${tag}.com`, years: 1, currency: "TRY", asAccountDomain: true, makeDefault: true }, { legalAcceptance: acceptance },
  );
  assert.equal(acctOrder.registration.asAccountDomain, true);
  assert.equal(acctOrder.registration.makeDefault, true);
  assert.equal(acctOrder.registration.deploymentId, null);
  await owner`UPDATE domain_registrations SET status = 'CANCELLED' WHERE id = ${acctOrder.registration.id}`;
  assert.equal((await owner`SELECT count(*)::int AS n FROM invoices WHERE user_id = ${customer}`)[0].n, 2, "reddedilen sipariş fatura bırakmaz (yalnız canlı sipariş + hesap alan adı siparişi faturası var)");

  // Kiracı yalıtımı.
  assert.equal((await domains.listDomainRegistrations(customer)).length, 2, "canlı sipariş + iptal edilen hesap alan adı siparişi");
  assert.equal((await domains.listDomainRegistrations(other)).length, 0);

  // Eksik profil.
  await owner`UPDATE users SET zip = NULL WHERE id = ${customer}`;
  await assert.rejects(
    () => domains.createDomainRegistration(customer, { domain: `second${tag}.com`, years: 1, currency: "TRY" }),
    (error) => error.code === "REGISTRANT_PROFILE_INCOMPLETE" && error.missingFields.includes("zip"),
  );
  await owner`UPDATE users SET zip = '34000' WHERE id = ${customer}`;

  // Faturalama adımı: ödenmemiş sipariş kaydedilmez; ödenince tam bir deneme yapılır
  // (sahte registrar 404 döndüğü için kalıcı hata → FAILED), idempotent yeniden çalıştırma çift deneme yapmaz.
  let summary = await domains.processPaidDomainRegistrations();
  assert.equal(summary.claimed, 0);
  await owner`SELECT invoice_mark_paid(${order.invoiceId}, 'MANUAL', 'test', NULL)`;
  summary = await domains.processPaidDomainRegistrations();
  assert.equal(summary.claimed, 1);
  assert.equal(summary.failed, 1);
  const [failed] = await owner`SELECT status, failure_code, attempts FROM domain_registrations WHERE id = ${order.registration.id}`;
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.attempts, 1);
  summary = await domains.processPaidDomainRegistrations();
  assert.equal(summary.claimed, 0, "FAILED kayıt otomatik yeniden denenmez");

  // FAILED ad ayrılmış kalır; yönetici yeniden dener ve kuyruğa geri girer.
  const retried = await domains.adminRetryDomainRegistration(adminId, order.registration.id);
  assert.equal(retried.status, "REGISTERING");
  await assert.rejects(() => domains.adminRetryDomainRegistration(adminId, order.registration.id), { code: "DOMAIN_REGISTRATION_NOT_RETRYABLE" });
  const listed = await domains.adminListDomainRegistrations(adminId, {});
  assert.ok(listed.some((row) => row.id === order.registration.id && row.invoiceStatus === "PAID"));

  // Ödenmemiş + vadesi geçmiş sipariş faturasıyla birlikte iptal olur ve alan adı serbest kalır.
  const second = await domains.createDomainRegistration(customer, { domain: `late${tag}.com`, years: 1, currency: "TRY" });
  await owner`UPDATE invoices SET due_at = NOW() - interval '1 hour' WHERE id = ${second.invoiceId}`;
  summary = await domains.processPaidDomainRegistrations();
  assert.ok(summary.cancelled >= 1);
  const [cancelled] = await owner`SELECT status FROM domain_registrations WHERE id = ${second.registration.id}`;
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal((await owner`SELECT status FROM invoices WHERE id = ${second.invoiceId}`)[0].status, "CANCELLED");
  const again = await domains.createDomainRegistration(other, { domain: `late${tag}.com`, years: 1, currency: "TRY" });
  assert.equal(again.registration.status, "PENDING_PAYMENT");

  // Doğrudan yazma uygulama rolüne kapalı.
  await assert.rejects(() => sql`UPDATE domain_tld_prices SET register_price = 1`, /permission denied/);
  await assert.rejects(() => sql`INSERT INTO domain_registrations (user_id, domain, tld, years, currency, register_price, renew_price) VALUES (${customer}, 'x.com', 'com', 1, 'TRY', 1, 1)`, /permission denied/);

  console.log("PASS: domain registration order, tenant isolation, paid-only claim, retry, cancel and write-protection against disposable DB (fake registrar)");
} finally {
  if (created.length) {
    await owner`DELETE FROM domain_registrations WHERE user_id = ANY(${created})`;
    await owner`DELETE FROM legal_acceptances WHERE user_id = ANY(${created})`;
    await owner`DELETE FROM payments WHERE user_id = ANY(${created})`;
    await owner`DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE user_id = ANY(${created}))`;
    await owner`DELETE FROM invoices WHERE user_id = ANY(${created})`;
    await owner`DELETE FROM users WHERE id = ANY(${created})`;
  }
  await owner`DELETE FROM domain_tld_prices WHERE tld IN ('com', 'net')`;
  await owner.end();
  await sql.end();
  const { default: redisClient } = await import("../config/redis.js");
  redisClient.disconnect?.();
}

import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Yalnız tek kullanımlık yerel veritabanı (bkz. CLAUDE.md); migration 138 uygulanmış olmalı.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw Error("Disposable local database required");
process.env.ACCOUNT_DOMAIN_EDGE_HOST = "edge.apps.example.test";

const { default: sql } = await import("../config/db.js");
const accounts = await import("./account-domains.js");

const owner = postgres({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_OWNER || "tiramisu",
  password: process.env.DB_OWNER_PASSWORD, database: process.env.DB_NAME,
});
const tag = crypto.randomUUID().slice(0, 8);
const created = [];
const edge = "edge.apps.example.test";
const resolverFor = ({ txt = {}, wildcard = true } = {}) => ({
  async resolveTxt(name) { return txt[name] ? [[txt[name]]] : []; },
  async resolveCname(host) { return wildcard && host.startsWith("dv-") ? [`${edge}.`] : []; },
  async resolve4() { return []; },
  async resolve6() { return []; },
});
try {
  const makeUser = async (name) => {
    const [user] = await owner`
      INSERT INTO users (email, password, role, status, email_verified, name, surname)
      VALUES (${`acct-${name}-${tag}@example.test`}, 'fixture', 'user', 'ACTIVE', true, 'Ayşe', 'Yılmaz')
      RETURNING id`;
    created.push(user.id);
    return user.id;
  };
  const alice = await makeUser("alice");
  const bob = await makeUser("bob");
  const domain = `ajans${tag}.com`;

  // Oluşturma: BEKLEYEN, TXT + joker kayıt, kiracıya özel.
  const first = await accounts.createAccountDomain(alice, `https://WWW.${domain}/`, { resolver: resolverFor() });
  assert.equal(first.status, "PENDING");
  assert.equal(first.domain, domain);
  assert.equal(first.wildcardReady, true);
  assert.deepEqual(first.records.map((r) => r.purpose + ":" + r.type), ["OWNERSHIP:TXT", "ROUTING:CNAME"]);
  await assert.rejects(accounts.createAccountDomain(alice, domain, { resolver: resolverFor() }), { code: "ACCOUNT_DOMAIN_EXISTS" });
  await assert.rejects(accounts.createAccountDomain(alice, "localhost"), { code: "ACCOUNT_DOMAIN_INVALID" });
  assert.equal((await accounts.listAccountDomains(bob)).domains.length, 0, "başka kullanıcı satırı görmez");

  // Başkasının satırına erişim: 404.
  await assert.rejects(accounts.verifyAccountDomain(bob, first.id, { resolver: resolverFor() }), { code: "ACCOUNT_DOMAIN_NOT_FOUND" });
  await assert.rejects(accounts.deleteAccountDomain(bob, first.id), { code: "ACCOUNT_DOMAIN_NOT_FOUND" });
  await assert.rejects(accounts.setAccountDomainAutoAssign(bob, first.id, true), { code: "ACCOUNT_DOMAIN_NOT_FOUND" });

  // Bekleyen satır varsayılan olamaz; TXT yokken doğrulama reddedilir.
  await assert.rejects(accounts.setAccountDomainAutoAssign(alice, first.id, true), { code: "ACCOUNT_DOMAIN_NOT_VERIFIED" });
  await assert.rejects(accounts.verifyAccountDomain(alice, first.id, { resolver: resolverFor() }), { code: "ACCOUNT_DOMAIN_OWNERSHIP_NOT_READY" });
  await assert.rejects(accounts.assignAccountSubdomain(alice, first.id, { deploymentId: crypto.randomUUID() }), { code: "ACCOUNT_DOMAIN_NOT_VERIFIED" });

  // Farklı hesapların BEKLEYEN satırları bir arada durabilir.
  const bobPending = await accounts.createAccountDomain(bob, domain, { resolver: resolverFor() });
  assert.equal(bobPending.status, "PENDING");

  // Alice doğrular; yalnız bir DOĞRULANMIŞ sahip olur.
  const [{ token }] = await owner`SELECT verification_token AS token FROM account_domains WHERE id = ${first.id}`;
  const txt = { [`_deployvera.${domain}`]: token };
  const verified = await accounts.verifyAccountDomain(alice, first.id, { resolver: resolverFor({ txt }) });
  assert.equal(verified.status, "VERIFIED");
  assert.deepEqual(verified.records.map((r) => r.note), ["WILDCARD"]);
  await owner`UPDATE account_domains SET verification_token = ${"deployvera-verification=bob"} WHERE id = ${bobPending.id}`;
  await assert.rejects(
    accounts.verifyAccountDomain(bob, bobPending.id, { resolver: resolverFor({ txt: { [`_deployvera.${domain}`]: "deployvera-verification=bob" } }) }),
    { code: "ACCOUNT_DOMAIN_IN_USE" },
  );
  await assert.rejects(accounts.createAccountDomain(await makeUser("carol"), domain), { code: "ACCOUNT_DOMAIN_IN_USE" });

  // Miras yalnız aynı kullanıcı + etiket sınırı.
  assert.equal((await accounts.findInheritedAccountDomain(alice, `musteri1.${domain}`)).domain, domain);
  assert.equal((await accounts.findInheritedAccountDomain(alice, domain)).domain, domain);
  assert.equal(await accounts.findInheritedAccountDomain(alice, `evil${domain}`), null);
  assert.equal(await accounts.findInheritedAccountDomain(bob, `musteri1.${domain}`), null);

  // Varsayılan: ikinci satır birincinin bayrağını temizler.
  const second = await accounts.createAccountDomain(alice, `second${tag}.com`, { resolver: resolverFor() });
  await owner`UPDATE account_domains SET status = 'VERIFIED', verified_at = now() WHERE id = ${second.id}`;
  await accounts.setAccountDomainAutoAssign(alice, first.id, true);
  await accounts.setAccountDomainAutoAssign(alice, second.id, true);
  const flags = await owner`SELECT domain, auto_assign FROM account_domains WHERE user_id = ${alice} ORDER BY domain`;
  assert.equal(flags.filter((row) => row.auto_assign).length, 1);
  assert.equal(flags.find((row) => row.auto_assign).domain, `second${tag}.com`);
  assert.equal(await accounts.autoAssignAccountSubdomain(alice, crypto.randomUUID(), { optOut: true }), null);
  // Seçilen alan: başkasının, doğrulanmamış ya da benzer adlı alan sessizce atlanır.
  const pendingDomain = await accounts.createAccountDomain(alice, `pending${tag}.com`, { resolver: resolverFor() });
  const randomDeployment = crypto.randomUUID();
  assert.equal(await accounts.autoAssignAccountSubdomain(bob, randomDeployment, { domain: `second${tag}.com` }), null, "başkasının alanı");
  assert.equal(await accounts.autoAssignAccountSubdomain(alice, randomDeployment, { domain: `evilsecond${tag}.com` }), null, "evil önekli alan");
  assert.equal(await accounts.autoAssignAccountSubdomain(alice, randomDeployment, { domain: pendingDomain.domain }), null, "doğrulanmamış alan");
  await accounts.deleteAccountDomain(alice, pendingDomain.id);

  // Doğrudan yazma uygulama rolünde yalnız kendi satırına izinli (RLS).
  await assert.rejects(
    sql`INSERT INTO account_domains (user_id, domain, verification_token) VALUES (${alice}, 'rls-check.example', 'x')`,
    /row-level security|violates|permission/,
  );

  // Silme ve sınır.
  await accounts.deleteAccountDomain(alice, second.id);
  assert.equal((await accounts.listAccountDomains(alice)).domains.length, 1);
  const filler = await makeUser("filler");
  for (let i = 0; i < 10; i += 1) await accounts.createAccountDomain(filler, `f${i}-${tag}.com`, { resolver: resolverFor() });
  await assert.rejects(accounts.createAccountDomain(filler, `f10-${tag}.com`), { code: "ACCOUNT_DOMAIN_LIMIT" });

  // Kayıt aracısından alınan ad: hemen DOĞRULANMIŞ + en iyi çaba joker CNAME.
  const registeredDomain = `reg${tag}.com`;
  const [registration] = await owner`
    INSERT INTO domain_registrations (user_id, domain, tld, status, years, currency, register_price, renew_price)
    VALUES (${bob}, ${registeredDomain}, 'com', 'ACTIVE', 1, 'TRY', 1, 1) RETURNING id`;
  const written = [];
  const registrar = { supportsDns: true, setDnsRecords: async (d, records) => { written.push({ d, records }); } };
  const shortcut = await accounts.createAccountDomain(bob, registeredDomain, { resolver: resolverFor({ wildcard: false }), registrar });
  assert.equal(shortcut.status, "VERIFIED");
  assert.equal(shortcut.registrationId, registration.id);
  assert.equal(shortcut.wildcardReady, false);
  assert.deepEqual(written, [{ d: registeredDomain, records: [{ type: "CNAME", name: `*.${registeredDomain}`, value: edge }] }]);
  const failingRegistrar = { supportsDns: true, setDnsRecords: async () => { throw new Error("registrar down"); } };
  await owner`DELETE FROM account_domains WHERE id = ${shortcut.id}`;
  assert.equal((await accounts.createAccountDomain(bob, registeredDomain, { resolver: resolverFor(), registrar: failingRegistrar })).status, "VERIFIED");

  // Satın alma akışı: hesap alan adı kurulumu idempotent; makeDefault yalnız varsayılan yoksa; DNS hatası satırı bozmaz.
  const buyer = await makeUser("buyer");
  const buyDomain = `buy${tag}.com`;
  const [buyReg] = await owner`
    INSERT INTO domain_registrations (user_id, domain, tld, status, years, currency, register_price, renew_price, as_account_domain, make_default)
    VALUES (${buyer}, ${buyDomain}, 'com', 'ACTIVE', 1, 'TRY', 1, 1, true, true) RETURNING id`;
  const buyWritten = [];
  const buyRegistrar = { supportsDns: true, setDnsRecords: async (d, records) => { buyWritten.push({ d, records }); } };
  const bought = await accounts.setupRegisteredAccountDomain(buyer, buyDomain, { registrationId: buyReg.id, makeDefault: true }, { resolver: resolverFor({ wildcard: false }), registrar: buyRegistrar });
  assert.equal(bought.status, "VERIFIED");
  assert.equal(bought.autoAssign, true);
  assert.equal(bought.registrationId, buyReg.id);
  assert.deepEqual(buyWritten[0].records, [{ type: "CNAME", name: `*.${buyDomain}`, value: edge }]);
  await accounts.setupRegisteredAccountDomain(buyer, buyDomain, { registrationId: buyReg.id, makeDefault: true }, { resolver: resolverFor(), registrar: buyRegistrar });
  assert.equal((await accounts.listAccountDomains(buyer)).domains.length, 1, "idempotent: ikinci satır oluşmaz");
  // Kullanıcının zaten varsayılanı varsa makeDefault onu ezmez.
  const buyDomain2 = `buytwo${tag}.com`;
  const [buyReg2] = await owner`
    INSERT INTO domain_registrations (user_id, domain, tld, status, years, currency, register_price, renew_price, as_account_domain, make_default)
    VALUES (${buyer}, ${buyDomain2}, 'com', 'ACTIVE', 1, 'TRY', 1, 1, true, true) RETURNING id`;
  const bought2 = await accounts.setupRegisteredAccountDomain(buyer, buyDomain2, { registrationId: buyReg2.id, makeDefault: true }, { resolver: resolverFor(), registrar: failingRegistrar });
  assert.equal(bought2.status, "VERIFIED", "DNS yazılamasa da satır oluşur");
  assert.equal(bought2.autoAssign, false);
  // Kullanıcı aynı adı daha önce elle (BEKLEYEN) eklediyse DOĞRULANMIŞ olarak yükseltilir.
  const manualDomain = `manual${tag}.com`;
  const manual = await accounts.createAccountDomain(buyer, manualDomain, { resolver: resolverFor() });
  assert.equal(manual.status, "PENDING");
  const [manualReg] = await owner`
    INSERT INTO domain_registrations (user_id, domain, tld, status, years, currency, register_price, renew_price, as_account_domain)
    VALUES (${buyer}, ${manualDomain}, 'com', 'ACTIVE', 1, 'TRY', 1, 1, true) RETURNING id`;
  const promoted = await accounts.setupRegisteredAccountDomain(buyer, manualDomain, { registrationId: manualReg.id }, { resolver: resolverFor(), registrar: buyRegistrar });
  assert.equal(promoted.id, manual.id);
  assert.equal(promoted.status, "VERIFIED");

  // Taban alt alan adı: kayıtlar/joker bölgesi taşınır, geçersiz değer reddedilir, değişiklik yeniden denetler.
  const baseUser = await makeUser("base");
  const baseDomain = `agency${tag}.com`;
  await assert.rejects(accounts.createAccountDomain(baseUser, baseDomain, { baseLabel: "a.b" }), { code: "ACCOUNT_BASE_LABEL_INVALID" });
  await assert.rejects(accounts.createAccountDomain(baseUser, baseDomain, { baseLabel: "www" }), { code: "ACCOUNT_BASE_LABEL_RESERVED" });
  const seenHosts = [];
  const baseResolver = {
    async resolveTxt() { return []; },
    async resolveCname(host) { seenHosts.push(host); return host.endsWith(`.apps.${baseDomain}`) ? [`${edge}.`] : []; },
    async resolve4() { return []; }, async resolve6() { return []; },
  };
  const withBase = await accounts.createAccountDomain(baseUser, baseDomain, { resolver: baseResolver, baseLabel: " Apps " });
  assert.equal(withBase.baseLabel, "apps");
  assert.equal(withBase.wildcardName, `*.apps.${baseDomain}`);
  assert.equal(withBase.wildcardReady, true);
  assert.deepEqual(withBase.records.map((r) => r.name), [`_deployvera.${baseDomain}`, `*.apps.${baseDomain}`]);
  assert.match(seenHosts.at(-1), new RegExp(`^dv-[0-9a-f]{8}\\.apps\\.${baseDomain.replace(/\./g, "\\.")}$`));
  await assert.rejects(accounts.setAccountDomainBaseLabel(bob, withBase.id, "x"), { code: "ACCOUNT_DOMAIN_NOT_FOUND" });
  await assert.rejects(accounts.setAccountDomainBaseLabel(baseUser, withBase.id, "bad label"), { code: "ACCOUNT_BASE_LABEL_INVALID" });
  // Değiştirince eski kontrol sonucu sıfırlanır ve yeni bölge denetlenir (yeni bölgede joker yok).
  const moved = await accounts.setAccountDomainBaseLabel(baseUser, withBase.id, "sites", { resolver: baseResolver });
  assert.equal(moved.baseLabel, "sites");
  assert.equal(moved.wildcardName, `*.sites.${baseDomain}`);
  assert.equal(moved.wildcardReady, false);
  const direct = await accounts.setAccountDomainBaseLabel(baseUser, withBase.id, null, { resolver: baseResolver });
  assert.equal(direct.baseLabel, null);
  assert.equal(direct.wildcardName, `*.${baseDomain}`);
  assert.equal((await accounts.listAccountDomains(baseUser)).domains[0].baseLabel, null);
  // Atama: PENDING satır reddedilir; DOĞRULANMIŞ + taban → hostname <etiket>.<taban>.<alan>; miras her derinlikte.
  await owner`UPDATE account_domains SET status = 'VERIFIED', verified_at = now(), base_label = 'apps' WHERE id = ${withBase.id}`;
  assert.equal((await accounts.findInheritedAccountDomain(baseUser, `musteri1.apps.${baseDomain}`)).domain, baseDomain);
  assert.equal((await accounts.findInheritedAccountDomain(baseUser, `a.b.apps.${baseDomain}`)).domain, baseDomain);
  assert.equal(await accounts.findInheritedAccountDomain(baseUser, `evil${baseDomain}`), null);
  await assert.rejects(accounts.assignAccountSubdomain(baseUser, withBase.id, { deploymentId: crypto.randomUUID(), label: "a.b" }), { code: "ACCOUNT_SUBDOMAIN_INVALID" });
  // DB CHECK sınırı: geçersiz taban doğrudan yazılamaz.
  await assert.rejects(owner`UPDATE account_domains SET base_label = 'WWW' WHERE id = ${withBase.id}`, /account_domains_base_label_valid|check/);
  await assert.rejects(owner`UPDATE account_domains SET base_label = 'www' WHERE id = ${withBase.id}`, /account_domains_base_label_valid|check/);

  // Kayıt aracısı joker CNAME'i taban bölgesine yazar.
  const regBaseDomain = `regbase${tag}.com`;
  await owner`
    INSERT INTO domain_registrations (user_id, domain, tld, status, years, currency, register_price, renew_price)
    VALUES (${baseUser}, ${regBaseDomain}, 'com', 'ACTIVE', 1, 'TRY', 1, 1)`;
  const baseWritten = [];
  const baseRegistrar = { supportsDns: true, setDnsRecords: async (d, records) => { baseWritten.push({ d, records }); } };
  const regBase = await accounts.createAccountDomain(baseUser, regBaseDomain, { resolver: baseResolver, registrar: baseRegistrar, baseLabel: "apps" });
  assert.equal(regBase.status, "VERIFIED");
  assert.deepEqual(baseWritten, [{ d: regBaseDomain, records: [{ type: "CNAME", name: `*.apps.${regBaseDomain}`, value: edge }] }]);

  console.log("PASS: account domains tenant isolation, single verified owner, inheritance, default flag, limit and registered-domain shortcut against disposable DB");
} finally {
  if (created.length) {
    await owner`DELETE FROM account_domains WHERE user_id = ANY(${created})`;
    await owner`DELETE FROM domain_registrations WHERE user_id = ANY(${created})`;
    await owner`DELETE FROM users WHERE id = ANY(${created})`;
  }
  await owner.end();
  await sql.end();
  const { default: redisClient } = await import("../config/redis.js");
  redisClient.disconnect?.();
}

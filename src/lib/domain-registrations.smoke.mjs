import assert from "node:assert/strict";
import {
  DomainRegistrationError,
  MAX_BIND_ATTEMPTS,
  MAX_REGISTRATION_ATTEMPTS,
  bindBackoffSeconds,
  buildSearchResults,
  classifyFailure,
  isUnsupportedTld,
  normalizeDomainQuery,
  planSearch,
  processDomainWork,
  registrantFromProfile,
  registrationBackoffSeconds,
  selectSearchTlds,
  splitSaleDomain,
} from "./domain-registration-core.js";
import { getRegistrar, RegistrarError } from "./registrar/index.js";

// ------------------------------------------------------------ normalizasyon ----
assert.deepEqual(normalizeDomainQuery("  Ornek "), { kind: "label", label: "ornek" });
assert.deepEqual(normalizeDomainQuery("https://WWW.Ornek.com/yol?x=1"), { kind: "domain", domain: "ornek.com" });
assert.deepEqual(normalizeDomainQuery("müşteri.com"), { kind: "domain", domain: "xn--mteri-kva70e.com" });
for (const bad of ["", "   ", "a b.com", "-ornek.com", "ornek-.com", "a..com", "user@ornek.com", "ornek.com:8080", "x".repeat(64) + ".com", undefined]) {
  assert.throws(() => normalizeDomainQuery(bad), (error) => error.code === "DOMAIN_INVALID", `reject ${bad}`);
}
console.log("✓ arama girdisi normalleştirme (etiket / tam ad / IDN / geçersiz)");

// ---------------------------------------------------------- fiyat seçimi ----
const row = (tld, register, renew = register + 1, currency = "TRY") => ({ tld, currency, register_price: String(register), renew_price: String(renew) });
const prices = [
  row("com", 350), row("net", 400), row("org", 380), row("io", 1500), row("dev", 500), row("app", 600),
  row("xyz", 90), row("info", 300), row("online", 100), row("site", 110), row("shop", 450), row("com.tr", 250), row("tr", 100),
];
const picked = selectSearchTlds(prices);
assert.equal(picked.length, 10, "en çok 10 uzantı");
assert.deepEqual(picked.slice(0, 3).map((entry) => entry.tld), ["com", "net", "org"], "tercih sırası");
assert.ok(!selectSearchTlds([row("com", 0)]).length, "fiyatsız/sıfır fiyatlı uzantı aranmaz");
assert.ok(!picked.some((entry) => isUnsupportedTld(entry.tld)), ".tr uzantıları etiket aramasına girmez");

const labelPlan = planSearch("Ornek", prices);
assert.equal(labelPlan.names.length, 10);
assert.ok(labelPlan.names.every((name) => name.startsWith("ornek.")));
const fullPlan = planSearch("https://ornek.com", prices);
assert.deepEqual(fullPlan.names, ["ornek.com"]);
const unsold = planSearch("ornek.museum", prices);
assert.deepEqual(unsold, { query: "ornek.museum", names: [], notSold: ["ornek.museum"] });

assert.equal(splitSaleDomain("ornek.com.tr", prices).tld, "com.tr", "en uzun satış eki");
assert.equal(splitSaleDomain("blog.ornek.com", prices), null, "alt alan adı kaydedilemez");
assert.equal(splitSaleDomain("ornek.museum", prices), null);
assert.equal(isUnsupportedTld("tr"), true);
assert.equal(isUnsupportedTld("com.tr"), true);
assert.equal(isUnsupportedTld("com"), false);
console.log("✓ satış fiyatı seçimi (tercih sırası, max 10, en uzun ek, satılmayan uzantı)");

// ---------------------------------------------------------- arama sonucu ----
const availability = [
  { domain: "ornek.com", available: true, premium: false, documentRequired: false },
  { domain: "ornek.net", available: false, premium: false, documentRequired: false },
  { domain: "ornek.org", available: true, premium: true, documentRequired: false },
  { domain: "ornek.io", available: true, premium: false, documentRequired: true },
  { domain: "ornek.com.tr", available: true, premium: false, documentRequired: false },
];
const plan = { query: "ornek", names: ["ornek.com", "ornek.net", "ornek.org", "ornek.io", "ornek.dev", "ornek.com.tr"], notSold: ["ornek.museum"] };
const results = Object.fromEntries(buildSearchResults(plan, prices, availability, 20).map((entry) => [entry.domain, entry]));
assert.equal(results["ornek.com"].available, true);
assert.deepEqual(results["ornek.com"].price, { currency: "TRY", register: 350, renew: 351, taxRate: 20 });
assert.equal(results["ornek.net"].reason, "TAKEN");
assert.equal(results["ornek.org"].reason, "PREMIUM");
assert.equal(results["ornek.io"].reason, "UNSUPPORTED");
assert.equal(results["ornek.dev"].reason, "UNSUPPORTED", "registrar yanıtında olmayan ad");
assert.equal(results["ornek.com.tr"].reason, "UNSUPPORTED", ".tr bu iterasyonda satılmaz");
assert.equal(results["ornek.museum"].reason, "NOT_SOLD");
assert.equal(results["ornek.museum"].price, null, "fiyatsız uzantıda fiyat yok");
assert.equal(results["ornek.museum"].available, false);
console.log("✓ arama sonuçları (fiyat yalnız satılan uzantıda, neden kodları)");

// -------------------------------------------------------- kayıt sahibi ----
const profile = { name: "Ayşe", surname: "Yılmaz", email: "ayse@example.com", phone: "0532 123 45 67", address: "Atatürk Cd. 1", city: "İstanbul", country: "Türkiye", zip: "34000" };
const complete = registrantFromProfile(profile);
assert.deepEqual(complete.missing, []);
assert.equal(complete.registrant.country, "TR");
assert.equal(complete.registrant.phoneCountryCode, "90");
assert.equal(complete.registrant.phone, "5321234567");
assert.equal(registrantFromProfile({ ...profile, phone: "+90 532 123 45 67" }).registrant.phone, "5321234567");
assert.equal(registrantFromProfile({ ...profile, phone: "905321234567" }).registrant.phone, "5321234567");
const de = registrantFromProfile({ ...profile, country: "Germany", phone: "+49 30 1234567" });
assert.equal(de.registrant.country, "DE");
assert.equal(de.registrant.phoneCountryCode, "49");
assert.equal(de.registrant.phone, "301234567");
const gaps = registrantFromProfile({ ...profile, zip: "", address: " ", phone: "12", country: "Atlantis" });
assert.deepEqual(gaps.missing.sort(), ["address", "country", "phone", "zip"].sort());
assert.equal(gaps.registrant, null);
console.log("✓ kayıt sahibi kişisi profilden türetilir; eksik alanlar bildirilir");

// ------------------------------------------------------ DNA istemcisi (sahte fetch) ----
assert.equal(getRegistrar({}), null, "env yok → null");
assert.equal(getRegistrar({ DOMAIN_REGISTRAR: "dna" }), null, "kimlik yok → null");
assert.equal(getRegistrar({ DOMAIN_REGISTRAR: "other", DNA_RESELLER_ID: "x", DNA_API_KEY: "y" }), null, "bilinmeyen sağlayıcı → null");

const SECRET = "super-secret-key-123";
const calls = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? "" : JSON.stringify(body)) });
const makeFetch = (handler) => async (url, init) => {
  calls.push({ url: String(url), init });
  return handler(new URL(url), init);
};
const dnaEnv = { DOMAIN_REGISTRAR: "dna", DNA_RESELLER_ID: "11111111-2222-3333-4444-555555555555", DNA_API_KEY: SECRET };

{
  const registrar = getRegistrar(dnaEnv, makeFetch((url, init) => {
    if (url.pathname.endsWith("/domains/bulk-search")) {
      return reply(200, { infos: [
        { domainName: "ornek.com", status: "available", isPremium: false },
        { domainName: "ornek.net", status: "notavailable", reason: "taken" },
      ] });
    }
    return reply(500);
  }));
  assert.equal(registrar.name, "dna");
  const found = await registrar.checkAvailability(["ornek.com", "ornek.net"]);
  assert.equal(found[0].available, true);
  assert.equal(found[1].available, false);
  const call = calls.at(-1);
  assert.equal(call.url, "https://api.domainresellerapi.com/api/v1/domains/bulk-search");
  assert.equal(call.init.headers["X-API-KEY"], SECRET);
  assert.equal(call.init.headers.__reseller, dnaEnv.DNA_RESELLER_ID);
  assert.ok(call.init.signal, "her çağrıda zaman aşımı sinyali");
  assert.equal(call.init.redirect, "error");
  assert.deepEqual(JSON.parse(call.init.body), [{ domainName: "ornek.com" }, { domainName: "ornek.net" }]);
}

{
  const ote = getRegistrar({ ...dnaEnv, DNA_TEST_MODE: "true" }, makeFetch(() => reply(200, { infos: [] })));
  await ote.checkAvailability(["ornek.com"]);
  assert.ok(calls.at(-1).url.startsWith("https://ote.domainresellerapi.com/api/v1/"));
  const alias = getRegistrar({ DOMAIN_REGISTRAR: "dna", DNA_USERNAME: "id", DNA_PASSWORD: "key" }, makeFetch(() => reply(200, {})));
  assert.equal(alias.name, "dna", "DNA_USERNAME/DNA_PASSWORD takma adları");
}

const expectError = async (status, expected, retryable) => {
  const registrar = getRegistrar(dnaEnv, makeFetch(() => reply(status, { error: { message: "internal detail with secret " + SECRET } })));
  await assert.rejects(() => registrar.getDomain("ornek.com").then(() => registrar.checkAvailability(["a.com"])).catch((e) => { throw e; }), (error) => {
    assert.ok(error instanceof RegistrarError);
    assert.equal(error.code, expected);
    assert.equal(error.retryable, retryable);
    assert.ok(!String(error.message).includes(SECRET) && !JSON.stringify(error).includes(SECRET), "kimlik/ham gövde hata mesajına sızmaz");
    return true;
  });
};
{
  // getDomain 404 → null; diğer durumlar sınıflanır.
  const missing = getRegistrar(dnaEnv, makeFetch(() => reply(404, { error: { message: "not found" } })));
  assert.equal(await missing.getDomain("ornek.com"), null);
  for (const [status, code, retryable] of [[401, "REGISTRAR_AUTH", false], [403, "REGISTRAR_AUTH", false], [429, "REGISTRAR_UNAVAILABLE", true], [503, "REGISTRAR_UNAVAILABLE", true]]) {
    const registrar = getRegistrar(dnaEnv, makeFetch(() => reply(status)));
    await assert.rejects(() => registrar.getDomain("ornek.com"), (error) => error.code === code && error.retryable === retryable);
  }
  const timeout = getRegistrar(dnaEnv, async () => { throw Object.assign(new Error("slow"), { name: "TimeoutError" }); });
  await assert.rejects(() => timeout.getDomain("ornek.com"), (error) => error.code === "REGISTRAR_TIMEOUT" && error.retryable === true);
  const network = getRegistrar(dnaEnv, async () => { throw new TypeError("fetch failed " + SECRET); });
  await assert.rejects(() => network.getDomain("ornek.com"), (error) => error.code === "REGISTRAR_UNREACHABLE" && error.retryable && !error.message.includes(SECRET));
  const balance = getRegistrar(dnaEnv, makeFetch(() => reply(400, { error: { message: "Insufficient balance" } })));
  await assert.rejects(() => balance.getDomain("ornek.com"), (error) => error.code === "REGISTRAR_BALANCE" && !error.retryable);
  await expectError(500, "REGISTRAR_UNAVAILABLE", true);
}

{
  const registrar = getRegistrar(dnaEnv, makeFetch((url) => {
    if (url.pathname.endsWith("/domains/info")) {
      return reply(200, { domainName: "Ornek.com", status: "Active", expirationDate: "2027-11-13T10:00:00Z", nameservers: ["ns1.domainnameapi.com"], objectId: "obj-1" });
    }
    if (url.pathname.endsWith("/domains/register-with-contacts")) {
      return reply(200, { success: true, domainId: "dom-9", status: "Active", expirationDate: "2027-11-13T00:00:00Z" });
    }
    return reply(200, {});
  }));
  const info = await registrar.getDomain("ornek.com");
  assert.equal(info.active, true);
  assert.equal(info.expiresAt.toISOString(), "2027-11-13T10:00:00.000Z");
  const registrant = registrantFromProfile(profile).registrant;
  const result = await registrar.register({ domain: "ornek.com", years: 2, registrant });
  assert.equal(result.ref, "dom-9");
  const body = JSON.parse(calls.at(-1).init.body);
  assert.equal(body.domainName, "ornek.com");
  assert.equal(body.period, 2);
  assert.equal(body.contacts.length, 4);
  assert.deepEqual(body.contacts.map((contact) => contact.contactType), ["Admin", "Tech", "Billing", "Registrant"]);
  assert.equal(body.contacts[0].country, "TR");
  assert.equal(body.contacts[0].phoneCountryCode, "90");
  const rejected = getRegistrar(dnaEnv, makeFetch(() => reply(200, { success: false, message: "Domain is not available" })));
  await assert.rejects(() => rejected.register({ domain: "ornek.com", years: 1, registrant }), (error) => error.code === "DOMAIN_UNAVAILABLE_AT_REGISTRAR" && !error.retryable);
}

{
  const zoneCalls = [];
  const registrar = getRegistrar(dnaEnv, makeFetch((url, init) => {
    zoneCalls.push(`${init.method} ${url.pathname.replace("/api/v1", "")}${url.search}`);
    if (init.method === "POST" && url.pathname.endsWith("/zones") && JSON.parse(init.body).zoneStruct.type === "CNAME") return reply(400, { error: { message: "exists" } });
    return reply(200, {});
  }));
  await registrar.setDnsRecords("ornek.com", [
    { type: "A", name: "ornek.com", value: "1.2.3.4" },
    { type: "A", name: "ornek.com", value: "5.6.7.8" },
    { type: "CNAME", name: "www.ornek.com", value: "abc.deployvera.app" },
  ]);
  assert.deepEqual(zoneCalls, [
    "POST /domains/zones?domainName=ornek.com",
    "POST /domains/zones?domainName=ornek.com",
    "PUT /domains/zones?domainName=ornek.com&recordName=www",
    "POST /domains/zones/apply?domainName=ornek.com",
  ]);
}
console.log("✓ DNA istemcisi: uç noktalar, başlıklar, zaman aşımı, hata sınıflama, sır sızıntısı yok, DNS bölgesi");

// ------------------------------------------------------------ durum makinesi ----
assert.equal(registrationBackoffSeconds(1), 60);
assert.equal(registrationBackoffSeconds(3), 240);
assert.equal(registrationBackoffSeconds(30), 6 * 3600);
assert.equal(bindBackoffSeconds(1), 300);
assert.equal(bindBackoffSeconds(30), 7200);
assert.deepEqual(classifyFailure(new RegistrarError("X", { retryable: true })), { code: "X", retry: true });
assert.deepEqual(classifyFailure(new DomainRegistrationError("REGISTRANT_PROFILE_INCOMPLETE")), { code: "REGISTRANT_PROFILE_INCOMPLETE", retry: false });
assert.deepEqual(classifyFailure(new Error("boom")), { code: "INTERNAL_ERROR", retry: true });

/** SQL işlevlerinin (db/137) anlamını bellekte taklit eder. */
function memoryStore(rows) {
  const now = () => Date.now();
  const log = { cancelled: 0 };
  const store = {
    rows,
    now: 0,
    async cancelUnpaid() { return log.cancelled; },
    async markExpired() { return 0; },
    async claim({ maxAttempts, leaseSeconds }) {
      for (const r of rows) {
        if (r.status === "REGISTERING" && r.attempts >= maxAttempts && r.nextAt <= store.now) { r.status = "FAILED"; r.failureCode ??= "ATTEMPTS_EXHAUSTED"; }
      }
      const due = rows.filter((r) => (r.status === "PENDING_PAYMENT" && r.invoicePaid)
        || (r.status === "REGISTERING" && r.attempts < maxAttempts && r.nextAt <= store.now));
      for (const r of due) { r.status = "REGISTERING"; r.attempts += 1; r.nextAt = store.now + leaseSeconds; }
      return due.map((r) => ({ id: r.id, userId: r.userId, domain: r.domain, years: r.years, deploymentId: r.deploymentId, includeWww: true, attempts: r.attempts }));
    },
    async complete(id, registrarName, ref, expiresAt) {
      const r = rows.find((x) => x.id === id);
      if (r.status !== "REGISTERING") return false;
      Object.assign(r, { status: "ACTIVE", registrar: registrarName, ref, expiresAt, failureCode: null, bindNextAt: r.deploymentId || r.asAccountDomain ? store.now : null });
      return true;
    },
    async fail(id, code, retryIn, maxAttempts) {
      const r = rows.find((x) => x.id === id);
      r.failureCode = code;
      if (retryIn === null || r.attempts >= maxAttempts) { r.status = "FAILED"; r.nextAt = null; } else { r.status = "REGISTERING"; r.nextAt = store.now + retryIn; }
      return r.status;
    },
    async bindClaim({ maxAttempts, leaseSeconds }) {
      const due = rows.filter((r) => r.status === "ACTIVE" && r.deploymentId && !r.boundAt && r.bindAttempts < maxAttempts && r.bindNextAt <= store.now);
      for (const r of due) { r.bindAttempts += 1; r.bindNextAt = store.now + leaseSeconds; }
      return due.map((r) => ({ id: r.id, userId: r.userId, domain: r.domain, deploymentId: r.deploymentId, includeWww: true, bindAttempts: r.bindAttempts }));
    },
    async accountClaim({ maxAttempts, leaseSeconds }) {
      const due = rows.filter((r) => r.status === "ACTIVE" && r.asAccountDomain && !r.boundAt && r.bindAttempts < maxAttempts && r.bindNextAt <= store.now);
      for (const r of due) { r.bindAttempts += 1; r.bindNextAt = store.now + leaseSeconds; }
      return due.map((r) => ({ id: r.id, userId: r.userId, domain: r.domain, makeDefault: Boolean(r.makeDefault), bindAttempts: r.bindAttempts }));
    },
    async bindResult(id, bound, retryIn) {
      const r = rows.find((x) => x.id === id);
      r.boundAt = bound ? store.now : null;
      r.bindNextAt = bound || retryIn === null ? null : store.now + retryIn;
    },
  };
  void now;
  return store;
}
const newRow = (overrides = {}) => ({
  id: `r-${Math.random().toString(16).slice(2)}`, userId: "u1", domain: "ornek.com", years: 1, deploymentId: null,
  status: "PENDING_PAYMENT", invoicePaid: true, attempts: 0, nextAt: null, failureCode: null,
  bindAttempts: 0, bindNextAt: null, boundAt: null, ...overrides,
});
function fakeRegistrar(script = {}) {
  const state = { registered: new Map(), registerCalls: 0, dnsCalls: [] };
  const registrar = {
    name: "fake",
    supportsDns: true,
    state,
    async getDomain(domain) {
      if (script.getDomain) await script.getDomain(state);
      return state.registered.get(domain) ?? null;
    },
    async register({ domain, years, registrant }) {
      state.registerCalls += 1;
      assert.ok(registrant?.email, "kayıt sahibi iletilir");
      if (script.register) await script.register(state, domain);
      const entry = { domain, status: "Active", active: true, expiresAt: new Date(Date.UTC(2027 + years, 0, 1)), ref: `ref-${domain}` };
      state.registered.set(domain, entry);
      return { ref: entry.ref, expiresAt: entry.expiresAt, status: "Active" };
    },
    async setDnsRecords(domain, records) { state.dnsCalls.push({ domain, records }); },
  };
  return registrar;
}
const baseDeps = (store, registrar, extra = {}) => ({
  store, registrar,
  loadRegistrant: async () => registrantFromProfile(profile).registrant,
  buildDnsRecords: async () => [{ type: "A", name: "ornek.com", value: "1.2.3.4" }],
  setCustomDomain: async () => ({}),
  log: () => {},
  ...extra,
});

{ // ödenmiş sipariş → tek kayıt → ACTIVE; tekrar çalıştırmak yeniden kayıt yapmaz
  const rows = [newRow()];
  const store = memoryStore(rows);
  const registrar = fakeRegistrar();
  const summary = await processDomainWork(baseDeps(store, registrar));
  assert.equal(summary.registered, 1);
  assert.equal(rows[0].status, "ACTIVE");
  assert.equal(rows[0].expiresAt.getUTCFullYear(), 2028);
  assert.equal(registrar.state.registerCalls, 1);
  await processDomainWork(baseDeps(store, registrar));
  assert.equal(registrar.state.registerCalls, 1, "ACTIVE kayıt tekrar işlenmez");
  const unpaid = [newRow({ invoicePaid: false })];
  await processDomainWork(baseDeps(memoryStore(unpaid), fakeRegistrar()));
  assert.equal(unpaid[0].status, "PENDING_PAYMENT", "ödenmemiş sipariş kaydedilmez");
  console.log("✓ ödenmiş sipariş tam bir kez kaydedilir; ödenmemiş beklemede kalır");
}

{ // idempotent: registrar zaten hesabımızda gösteriyorsa register çağrılmaz
  const rows = [newRow()];
  const registrar = fakeRegistrar();
  registrar.state.registered.set("ornek.com", { domain: "ornek.com", status: "Active", active: true, expiresAt: new Date("2028-02-02T00:00:00Z"), ref: "pre" });
  await processDomainWork(baseDeps(memoryStore(rows), registrar));
  assert.equal(registrar.state.registerCalls, 0);
  assert.equal(rows[0].status, "ACTIVE");
  assert.equal(rows[0].ref, "pre");
  console.log("✓ registrarda var olan alan adı başarı sayılır (idempotent, çift kayıt yok)");
}

{ // kayıt başarılı ama yanıt kaybolmuş (zaman aşımı): sonraki deneme yeniden kayıt yapmaz
  const rows = [newRow()];
  const store = memoryStore(rows);
  let first = true;
  const registrar = fakeRegistrar({
    register: async (state, domain) => {
      if (first) {
        first = false;
        state.registered.set(domain, { domain, status: "Active", active: true, expiresAt: new Date("2028-01-01T00:00:00Z"), ref: "late" });
        throw new RegistrarError("REGISTRAR_TIMEOUT", { retryable: true });
      }
    },
  });
  let summary = await processDomainWork(baseDeps(store, registrar));
  assert.equal(summary.retrying, 1);
  assert.equal(rows[0].status, "REGISTERING");
  assert.equal(rows[0].failureCode, "REGISTRAR_TIMEOUT");
  await processDomainWork(baseDeps(store, registrar));
  assert.equal(rows[0].status, "REGISTERING", "geri çekilme süresi dolmadan yeniden denenmez");
  store.now += registrationBackoffSeconds(1) + 1;
  summary = await processDomainWork(baseDeps(store, registrar));
  assert.equal(rows[0].status, "ACTIVE");
  assert.equal(registrar.state.registerCalls, 1, "zaman aşımından sonra çift kayıt denenmedi");
  console.log("✓ zaman aşımı sonrası yeniden deneme çift kayıt oluşturmaz");
}

{ // sınırlı deneme: geçici hata → REGISTERING → 5. denemede FAILED; admin yeniden deneyince yeniden kuyruğa girer
  const rows = [newRow()];
  const store = memoryStore(rows);
  const registrar = fakeRegistrar({ register: async () => { throw new RegistrarError("REGISTRAR_UNAVAILABLE", { retryable: true, status: 503 }); } });
  for (let attempt = 1; attempt <= MAX_REGISTRATION_ATTEMPTS; attempt += 1) {
    await processDomainWork(baseDeps(store, registrar));
    assert.equal(rows[0].attempts, attempt);
    assert.equal(rows[0].status, attempt < MAX_REGISTRATION_ATTEMPTS ? "REGISTERING" : "FAILED");
    store.now += 7 * 3600;
  }
  assert.equal(rows[0].failureCode, "REGISTRAR_UNAVAILABLE");
  const calls = registrar.state.registerCalls;
  await processDomainWork(baseDeps(store, registrar));
  assert.equal(registrar.state.registerCalls, calls, "FAILED kayıt otomatik yeniden denenmez");
  // yönetici yeniden dener (db: admin_retry_domain_registration)
  Object.assign(rows[0], { status: "REGISTERING", attempts: 0, failureCode: null, nextAt: store.now });
  const healthy = fakeRegistrar();
  await processDomainWork(baseDeps(store, healthy));
  assert.equal(rows[0].status, "ACTIVE");
  console.log("✓ geçici hatalarda üstel geri çekilme, 5 denemede FAILED, yönetici yeniden denemesi");
}

{ // kalıcı hata (bakiye / eksik profil) hemen FAILED
  const balanceRows = [newRow()];
  await processDomainWork(baseDeps(memoryStore(balanceRows), fakeRegistrar({ register: async () => { throw new RegistrarError("REGISTRAR_BALANCE"); } })));
  assert.equal(balanceRows[0].status, "FAILED");
  assert.equal(balanceRows[0].failureCode, "REGISTRAR_BALANCE");
  const profileRows = [newRow()];
  const registrar = fakeRegistrar();
  await processDomainWork(baseDeps(memoryStore(profileRows), registrar, {
    loadRegistrant: async () => { throw new DomainRegistrationError("REGISTRANT_PROFILE_INCOMPLETE"); },
  }));
  assert.equal(profileRows[0].status, "FAILED");
  assert.equal(registrar.state.registerCalls, 0, "eksik profilde registrar çağrılmaz");
  // kayıt henüz tamamlanmamış (WaitingForRegistration): yeniden dene
  const pendingRows = [newRow()];
  const pending = fakeRegistrar();
  pending.state.registered.set("ornek.com", { domain: "ornek.com", status: "WaitingForRegistration", active: false, expiresAt: null, ref: null });
  await processDomainWork(baseDeps(memoryStore(pendingRows), pending));
  assert.equal(pendingRows[0].status, "REGISTERING");
  assert.equal(pendingRows[0].failureCode, "REGISTRY_PENDING");
  console.log("✓ kalıcı hatalar hemen FAILED; bekleyen kayıt yeniden denenir");
}

{ // registrar yokken yalnız iptal/süre adımı çalışır, sipariş kaydedilmez
  const rows = [newRow()];
  const summary = await processDomainWork(baseDeps(memoryStore(rows), null));
  assert.equal(summary.claimed, 0);
  assert.equal(rows[0].status, "PENDING_PAYMENT");
  console.log("✓ registrar yokken ödenmiş sipariş sessizce beklemede kalır (kayıt denenmez)");
}

{ // hesap alan adı: ACTIVE olunca kurulur; hata satırı bırakmaz ama gecikmeyle yeniden dener; proje bağlama çağrılmaz
  const rows = [newRow({ asAccountDomain: true, makeDefault: true })];
  const store = memoryStore(rows);
  const registrar = fakeRegistrar();
  const setups = [];
  let failSetup = true;
  let bindCalls = 0;
  const deps = baseDeps(store, registrar, {
    setCustomDomain: async () => { bindCalls += 1; },
    setupAccountDomain: async (row) => {
      setups.push({ domain: row.domain, userId: row.userId, makeDefault: row.makeDefault });
      if (failSetup) throw Object.assign(new Error("db"), { code: "X" });
    },
  });
  let summary = await processDomainWork(deps);
  assert.equal(rows[0].status, "ACTIVE");
  assert.equal(summary.accountDomains, 0);
  assert.equal(rows[0].boundAt, null, "başarısız kurulum tamamlanmış sayılmaz");
  assert.ok(rows[0].bindNextAt > store.now, "gecikmeyle yeniden denenir");
  failSetup = false;
  store.now += bindBackoffSeconds(1) + 1;
  summary = await processDomainWork(deps);
  assert.equal(summary.accountDomains, 1);
  assert.ok(rows[0].boundAt !== null);
  assert.deepEqual(setups.at(-1), { domain: "ornek.com", userId: "u1", makeDefault: true });
  await processDomainWork(deps);
  assert.equal(setups.length, 2, "tamamlanan sipariş yeniden kurulmaz");
  assert.equal(bindCalls, 0, "hesap alan adı siparişi projeye bağlanmaz");
  assert.equal(registrar.state.registerCalls, 1);
  // Hesap alan adı olmayan sipariş kurulum çağırmaz.
  const plain = [newRow()];
  const plainSetups = [];
  await processDomainWork(baseDeps(memoryStore(plain), fakeRegistrar(), { setupAccountDomain: async (r) => { plainSetups.push(r); } }));
  assert.equal(plainSetups.length, 0);
  console.log("✓ hesap alan adı siparişi ACTIVE sonrası kurulur, hata yeniden denenir, tekrar çalıştırma idempotent");
}

{ // proje bağlama: DNS kayıtları + setCustomDomain({ownershipProven}); hata kaydı bozmaz, gecikmeyle yeniden dener
  const rows = [newRow({ deploymentId: "d1" })];
  const store = memoryStore(rows);
  const registrar = fakeRegistrar();
  const bindCalls = [];
  let failBind = true;
  const deps = baseDeps(store, registrar, {
    setCustomDomain: async (...args) => {
      bindCalls.push(args);
      if (failBind) throw Object.assign(new Error("dns"), { code: "CUSTOM_DOMAIN_DNS_MISMATCH" });
      return {};
    },
  });
  let summary = await processDomainWork(deps);
  assert.equal(rows[0].status, "ACTIVE", "bağlama hatası kaydı başarısız yapmaz");
  assert.equal(summary.bound, 0);
  assert.equal(rows[0].boundAt, null);
  assert.deepEqual(bindCalls[0], ["u1", "d1", "ornek.com", { includeWww: true, ownershipProven: true }]);
  assert.equal(registrar.state.dnsCalls.length, 1, "DNS kayıtları registrarda yazıldı");
  await processDomainWork(deps);
  assert.equal(bindCalls.length, 1, "geri çekilme dolmadan yeniden denenmez");
  failBind = false;
  store.now += bindBackoffSeconds(1) + 601;
  summary = await processDomainWork(deps);
  assert.equal(summary.bound, 1);
  assert.ok(rows[0].boundAt !== null);
  const total = bindCalls.length;
  await processDomainWork(deps);
  assert.equal(bindCalls.length, total, "bağlanan kayıt tekrar işlenmez");

  // DNS yazımı başarısız olsa da bağlama denenir; deneme sayısı sınırlıdır
  const exhaust = [newRow({ deploymentId: "d2", status: "ACTIVE", invoicePaid: true, bindNextAt: 0 })];
  const exhaustStore = memoryStore(exhaust);
  const brokenDns = fakeRegistrar();
  brokenDns.setDnsRecords = async () => { throw new RegistrarError("REGISTRAR_UNAVAILABLE", { retryable: true }); };
  let n = 0;
  const alwaysFail = baseDeps(exhaustStore, brokenDns, { setCustomDomain: async () => { n += 1; throw new Error("x"); } });
  for (let i = 0; i < MAX_BIND_ATTEMPTS + 3; i += 1) {
    await processDomainWork(alwaysFail);
    exhaustStore.now += 3 * 3600;
  }
  assert.equal(n, MAX_BIND_ATTEMPTS, "bağlama denemesi sınırlı");
  assert.equal(exhaust[0].status, "ACTIVE");
  console.log("✓ alan adı projeye bağlanır (DNS + ownershipProven); hata kaydı bozmaz, deneme sınırlı");
}

console.log("domain-registrations.smoke: tamam");

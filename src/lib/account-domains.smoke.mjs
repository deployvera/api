import assert from "node:assert/strict";
import {
  AccountDomainError,
  accountDomainEdgeTarget,
  buildAccountDomainRecords,
  checkWildcardDns,
  defaultSubdomainLabel,
  deploymentLabelSource,
  hostUnderDomain,
  accountDomainZone,
  matchAccountDomain,
  newAccountDomainEdgeHost,
  normalizeBaseLabel,
  subdomainHost,
  normalizeChosenDomain,
  runAutoAssign,
  subdomainCandidates,
  validateSubdomainLabel,
} from "./account-domain-core.js";

// Etiket doğrulama.
assert.equal(validateSubdomainLabel(" Musteri1 "), "musteri1");
for (const bad of ["", "-a", "a-", "a.b", "a b", "ü", "x".repeat(64), null, undefined, 5, "*"]) {
  assert.throws(() => validateSubdomainLabel(bad), (e) => e instanceof AccountDomainError && e.code === "ACCOUNT_SUBDOMAIN_INVALID");
}
assert.equal(validateSubdomainLabel("x".repeat(63)), "x".repeat(63));

// Varsayılan etiket (Türkçe karakterler, sınırlar, yedek).
assert.equal(defaultSubdomainLabel("Müşteri Şirketi"), "musteri-sirketi");
assert.equal(defaultSubdomainLabel("Kırmızı İş  Ğ"), "kirmizi-is-g");
assert.equal(defaultSubdomainLabel("  --My_App!! "), "my-app");
assert.equal(defaultSubdomainLabel("!!!"), "app");
assert.equal(defaultSubdomainLabel(""), "app");
assert.equal(defaultSubdomainLabel(undefined), "app");
const long = defaultSubdomainLabel("abcdefghij-abcdefghi-xyz-more");
assert.ok(long.length <= 24 && !long.endsWith("-"));
assert.doesNotThrow(() => validateSubdomainLabel(defaultSubdomainLabel("Çok Uzun Bir Proje Adı Burada")));

// Çakışma etiketleri.
assert.deepEqual(subdomainCandidates("blog"), ["blog", "blog-2", "blog-3", "blog-4", "blog-5", "blog-6", "blog-7", "blog-8", "blog-9"]);

// Miras eşleşmesi: eşit ya da etiket sınırında alt ad; evilajans.com eşleşmemeli.
assert.equal(hostUnderDomain("ajans.com", "ajans.com"), true);
assert.equal(hostUnderDomain("musteri1.ajans.com", "ajans.com"), true);
assert.equal(hostUnderDomain("a.b.ajans.com", "ajans.com"), true);
assert.equal(hostUnderDomain("Musteri1.Ajans.com.", "ajans.com"), true);
assert.equal(hostUnderDomain("evilajans.com", "ajans.com"), false);
assert.equal(hostUnderDomain("ajans.com.evil.io", "ajans.com"), false);
assert.equal(hostUnderDomain("com", "ajans.com"), false);
assert.equal(hostUnderDomain("", "ajans.com"), false);
const owned = [{ id: "1", domain: "ajans.com" }, { id: "2", domain: "apps.ajans.com" }];
assert.equal(matchAccountDomain("x.apps.ajans.com", owned).id, "2");
assert.equal(matchAccountDomain("x.ajans.com", owned).id, "1");
assert.equal(matchAccountDomain("evilajans.com", owned), null);
assert.equal(matchAccountDomain("ajans.com", []), null);

// Edge hedefi.
assert.equal(accountDomainEdgeTarget({ ACCOUNT_DOMAIN_EDGE_HOST: "Edge.Example.com." }), "edge.example.com");
assert.equal(accountDomainEdgeTarget({ DEPLOY_BASE_DOMAIN: "apps.deployvera.com" }), "edge.apps.deployvera.com");
assert.equal(accountDomainEdgeTarget({ ACCOUNT_DOMAIN_EDGE_HOST: "a.b", DEPLOY_BASE_DOMAIN: "x.y" }), "a.b");
assert.equal(accountDomainEdgeTarget({}), null);

// Yeni alan adına özel edge adı: *.<taban> jokeri altında kalır, böylece bugün aynı IP'ye çözülür
// ve ikinci sunucuda alan adı başına çevrilebilir. Joker kapsamı dışındaki edge'de eski ortak hedef.
const hex = () => "a1b2c3d4";
assert.equal(newAccountDomainEdgeHost({ DEPLOY_BASE_DOMAIN: "apps.deployvera.com" }, hex), "a1b2c3d4.edge.apps.deployvera.com");
assert.equal(newAccountDomainEdgeHost({ ACCOUNT_DOMAIN_EDGE_HOST: "edge.apps.deployvera.com", DEPLOY_BASE_DOMAIN: "apps.deployvera.com" }, hex), "a1b2c3d4.edge.apps.deployvera.com");
assert.equal(newAccountDomainEdgeHost({ ACCOUNT_DOMAIN_EDGE_HOST: "edge.example.com", DEPLOY_BASE_DOMAIN: "apps.deployvera.com" }, hex), null);
assert.equal(newAccountDomainEdgeHost({ ACCOUNT_DOMAIN_EDGE_HOST: "apps.deployvera.com", DEPLOY_BASE_DOMAIN: "apps.deployvera.com" }, hex), null, "uygulama adlarıyla çakışmasın");
assert.equal(newAccountDomainEdgeHost({}, hex), null);
assert.match(newAccountDomainEdgeHost({ DEPLOY_BASE_DOMAIN: "apps.deployvera.com" }), /^[0-9a-f]{8}\.edge\.apps\.deployvera\.com$/);

// Kayıt üretimi.
const edge = "edge.apps.deployvera.com";
assert.deepEqual(buildAccountDomainRecords({ domain: "ajans.com", status: "PENDING", token: "tok", edgeTarget: edge }), [
  { type: "TXT", name: "_deployvera.ajans.com", value: "tok", purpose: "OWNERSHIP" },
  { type: "CNAME", name: "*.ajans.com", value: edge, purpose: "ROUTING", note: "WILDCARD" },
]);
assert.deepEqual(buildAccountDomainRecords({ domain: "ajans.com", status: "VERIFIED", token: "tok", edgeTarget: edge }), [
  { type: "CNAME", name: "*.ajans.com", value: edge, purpose: "ROUTING", note: "WILDCARD" },
]);
assert.equal(buildAccountDomainRecords({ domain: "ajans.com", status: "VERIFIED", token: "t", edgeTarget: null }).length, 0);

// Joker denetimi: rastgele dv-<8 hex> etiketi sorgulanır.
let queried = null;
const cnameResolver = {
  async resolveCname(host) { queried = host; return [`${edge}.`]; },
  async resolve4() { return []; }, async resolve6() { return []; },
};
assert.equal(await checkWildcardDns("ajans.com", edge, { resolver: cnameResolver }), true);
assert.match(queried, /^dv-[0-9a-f]{8}\.ajans\.com$/);
const emptyResolver = { async resolveCname() { return []; }, async resolve4() { return []; }, async resolve6() { return []; } };
assert.equal(await checkWildcardDns("ajans.com", edge, { resolver: emptyResolver }), false);
const addressResolver = {
  async resolveCname() { return []; },
  async resolve4(host) { return host === edge ? ["203.0.113.5"] : ["203.0.113.5"]; },
  async resolve6() { return []; },
};
assert.equal(await checkWildcardDns("ajans.com", edge, { resolver: addressResolver }), true);
assert.equal(await checkWildcardDns("ajans.com", null, { resolver: addressResolver }), null);
const brokenResolver = { async resolveCname() { throw Object.assign(new Error("boom"), { code: "EWHATEVER" }); } };
assert.equal(await checkWildcardDns("ajans.com", edge, { resolver: brokenResolver }), null);

// Otomatik atama.
const calls = [];
const deps = (overrides = {}) => ({
  defaultDomain: async () => ({ domain: "ajans.com" }),
  verifiedDomain: async (userId, domain) => (["ajans.com", "studio.com"].includes(domain) ? { domain } : null),
  deployment: async () => ({ name: "Müşteri Şirketi" }),
  assign: async (userId, deploymentId, hostname) => { calls.push(hostname); return { id: deploymentId, custom_domain: hostname }; },
  ...overrides,
});
let result = await runAutoAssign("u1", "d1", {}, deps());
assert.equal(result.hostname, "musteri-sirketi.ajans.com");
assert.equal(result.deployment.custom_domain, "musteri-sirketi.ajans.com");

calls.length = 0;
assert.equal(await runAutoAssign("u1", "d1", { optOut: true }, deps()), null);
assert.equal(calls.length, 0, "opt-out hiçbir şey atamaz");
assert.equal(await runAutoAssign("u1", "d1", {}, deps({ defaultDomain: async () => null })), null);

result = await runAutoAssign("u1", "d1", { label: "Musteri1" }, deps({ deployment: async () => { throw new Error("ad okunmamalı"); } }));
assert.equal(result.hostname, "musteri1.ajans.com");
await assert.rejects(runAutoAssign("u1", "d1", { label: "bad label" }, deps()), { code: "ACCOUNT_SUBDOMAIN_INVALID" });

// Seçilen alan: yalnız kullanıcının doğrulanmış alanları; diğerleri sessizce atlanır.
calls.length = 0;
result = await runAutoAssign("u1", "d1", { domain: " Studio.COM. ", label: "site" }, deps());
assert.equal(result.hostname, "site.studio.com");
result = await runAutoAssign("u1", "d1", { domain: "studio.com" }, deps({ defaultDomain: async () => null }));
assert.equal(result.hostname, "musteri-sirketi.studio.com", "varsayılan yokken açık seçim atanır");
for (const bad of ["evilajans.com", "ajans.com.evil.io", "baskasi.com", "www.ajans.com", "x.ajans.com", 5, {}]) {
  calls.length = 0;
  assert.equal(await runAutoAssign("u1", "d1", { domain: bad }, deps()), null, `reddedilmeli: ${JSON.stringify(bad)}`);
  assert.equal(calls.length, 0, "reddedilen alan için atama yapılmaz (varsayılana da düşülmez)");
}
assert.equal(await runAutoAssign("u1", "d1", { domain: "studio.com", optOut: true }, deps()), null);
assert.equal(normalizeChosenDomain(" A.com. "), "a.com");
assert.equal(normalizeChosenDomain(""), null);

// Çakışma: -2, -3 denenir.
const taken = new Set(["musteri-sirketi.ajans.com", "musteri-sirketi-2.ajans.com"]);
result = await runAutoAssign("u1", "d1", {}, deps({
  assign: async (u, d, hostname) => {
    if (taken.has(hostname)) throw Object.assign(new Error("in use"), { code: "CUSTOM_DOMAIN_IN_USE" });
    return { custom_domain: hostname };
  },
}));
assert.equal(result.hostname, "musteri-sirketi-3.ajans.com");

// Hepsi doluysa CUSTOM_DOMAIN_IN_USE; başka hata ilk denemede yayılır.
let attempts = 0;
await assert.rejects(runAutoAssign("u1", "d1", {}, deps({
  assign: async () => { attempts += 1; throw Object.assign(new Error("in use"), { code: "CUSTOM_DOMAIN_IN_USE" }); },
})), { code: "CUSTOM_DOMAIN_IN_USE" });
assert.equal(attempts, 9);
attempts = 0;
await assert.rejects(runAutoAssign("u1", "d1", {}, deps({
  assign: async () => { attempts += 1; throw Object.assign(new Error("dns"), { code: "CUSTOM_DOMAIN_DNS_NOT_READY" }); },
})), { code: "CUSTOM_DOMAIN_DNS_NOT_READY" });
assert.equal(attempts, 1);

// Yeni projenin adı buildSlug çıktısıdır; rastgele son ek varsayılan etikete taşınmaz.
assert.equal(deploymentLabelSource({ name: "musteri1-a3f9c2", domain: "https://musteri1-a3f9c2.apps.deployvera.com" }), "musteri1");
assert.equal(defaultSubdomainLabel(deploymentLabelSource({ name: "musteri1-a3f9c2", domain: "https://musteri1-a3f9c2.apps.deployvera.com" })), "musteri1");
// Yeniden adlandırılmış proje: ad olduğu gibi.
assert.equal(deploymentLabelSource({ name: "proje-abcdef", domain: "https://x-123456.apps.deployvera.com" }), "proje-abcdef");
assert.equal(deploymentLabelSource({ name: "Müşteri Şirketi", domain: null }), "Müşteri Şirketi");

// Taban alt alan adı (musteri1.apps.ajans.com).
assert.equal(normalizeBaseLabel(undefined), null);
assert.equal(normalizeBaseLabel(null), null);
assert.equal(normalizeBaseLabel("  "), null);
assert.equal(normalizeBaseLabel(" Apps "), "apps");
assert.equal(normalizeBaseLabel("x".repeat(63)), "x".repeat(63));
for (const bad of ["-a", "a-", "a.b", "a b", "ü", "x".repeat(64), "*", 5, {}, "_deployvera"]) {
  assert.throws(() => normalizeBaseLabel(bad), (e) => e instanceof AccountDomainError && e.code === "ACCOUNT_BASE_LABEL_INVALID", `geçersiz: ${JSON.stringify(bad)}`);
}
assert.throws(() => normalizeBaseLabel("WWW"), { code: "ACCOUNT_BASE_LABEL_RESERVED" });
assert.equal(accountDomainZone("ajans.com", "apps"), "apps.ajans.com");
assert.equal(accountDomainZone("ajans.com", null), "ajans.com");
assert.equal(subdomainHost("musteri1", "ajans.com", "apps"), "musteri1.apps.ajans.com");
assert.equal(subdomainHost("musteri1", "ajans.com", null), "musteri1.ajans.com");
// Joker kaydı taban bölgesine taşınır; sahiplik TXT'si kök alanda kalır.
assert.deepEqual(buildAccountDomainRecords({ domain: "ajans.com", status: "PENDING", token: "tok", edgeTarget: edge, baseLabel: "apps" }), [
  { type: "TXT", name: "_deployvera.ajans.com", value: "tok", purpose: "OWNERSHIP" },
  { type: "CNAME", name: "*.apps.ajans.com", value: edge, purpose: "ROUTING", note: "WILDCARD" },
]);
// Joker denetimi tam bölgeyi sorgular.
queried = null;
assert.equal(await checkWildcardDns(accountDomainZone("ajans.com", "apps"), edge, { resolver: cnameResolver }), true);
assert.match(queried, /^dv-[0-9a-f]{8}\.apps\.ajans\.com$/);
// Miras her derinlikte sürer, etiket sınırı korunur.
assert.equal(hostUnderDomain("musteri1.apps.ajans.com", "ajans.com"), true);
assert.equal(hostUnderDomain("a.b.apps.ajans.com", "ajans.com"), true);
assert.equal(hostUnderDomain("musteri1.evilapps.ajans.com.evil.io", "ajans.com"), false);
assert.equal(hostUnderDomain("evilajans.com", "ajans.com"), false);
// Otomatik atama tabanı kullanır.
const baseCalls = [];
const baseDeps = {
  defaultDomain: async () => ({ domain: "ajans.com", baseLabel: "apps" }),
  verifiedDomain: async (u, d) => (d === "studio.com" ? { domain: d, baseLabel: null } : d === "ajans.com" ? { domain: d, baseLabel: "apps" } : null),
  deployment: async () => ({ name: "Müşteri Şirketi" }),
  assign: async (u, d, hostname) => { baseCalls.push(hostname); return { custom_domain: hostname }; },
};
assert.equal((await runAutoAssign("u1", "d1", {}, baseDeps)).hostname, "musteri-sirketi.apps.ajans.com");
assert.equal((await runAutoAssign("u1", "d1", { label: "Site", domain: "ajans.com" }, baseDeps)).hostname, "site.apps.ajans.com");
assert.equal((await runAutoAssign("u1", "d1", { label: "site", domain: "studio.com" }, baseDeps)).hostname, "site.studio.com");

console.log("PASS: account domain labels, suffix inheritance, records, wildcard check and auto-assign order");

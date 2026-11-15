import assert from "node:assert/strict";
import crypto from "node:crypto";
import { detectDnsProvider, matchDnsProvider, findZone, DnsProviderError } from "./dns-providers.js";
import { buildDomainConnectUrl } from "./domain-connect.js";
import { checkRecordsSeen } from "./dns-check.js";

const enotfound = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
const resolverFor = ({ ns = {}, txt = {}, cname = {}, a = {}, fail = null } = {}) => ({
  async resolveNs(name) { if (fail) throw Object.assign(new Error("x"), { code: fail }); if (ns[name]) return ns[name]; throw enotfound(); },
  async resolveTxt(name) { if (txt[name]) return [[txt[name]]]; throw enotfound(); },
  async resolveCname(name) { if (cname[name]) return [cname[name]]; throw enotfound(); },
  async resolve4(name) { if (a[name]) return a[name]; throw enotfound(); },
  async resolve6() { throw enotfound(); },
});

// Desen eşleştirme (Türk sağlayıcılar dahil)
const cases = {
  cloudflare: ["amy.ns.cloudflare.com"], godaddy: ["ns01.domaincontrol.com"], namecheap: ["dns1.registrar-servers.com"],
  ionos: ["ns1081.ui-dns.com"], route53: ["ns-1.awsdns-01.org"], "google-cloud-dns": ["ns-cloud-a1.googledomains.com"],
  hostinger: ["ns1.dns-parking.com"], natro: ["ns1.natrohost.com"], turhost: ["ns1.turhost.com"],
  isimtescil: ["ns1.isimtescil.net"], guzelhosting: ["ns1.guzelhosting.com"], domainnameapi: ["ns1.domainnameapi.com"],
  vercel: ["ns1.vercel-dns.com"], wix: ["ns10.wixdns.net"], squarespace: ["ns1.squarespacedns.com"], ns1: ["dns1.p01.nsone.net"],
  hetzner: ["hydrogen.ns.hetzner.com"], ovh: ["dns1.ovh.net"], digitalocean: ["ns1.digitalocean.com"],
};
for (const [id, ns] of Object.entries(cases)) assert.equal(matchDnsProvider(ns)?.id, id, id);
assert.equal(matchDnsProvider(["ns1.yandex.net"]), null);
assert.equal(matchDnsProvider([]), null);

// Bölge yürüyüşü: musteri1.ajans.com → ajans.com
const ns = { "ajans.com": ["Amy.NS.Cloudflare.com.", "bob.ns.cloudflare.com"] };
assert.deepEqual(await findZone("musteri1.ajans.com", resolverFor({ ns })), {
  zone: "ajans.com", nameservers: ["amy.ns.cloudflare.com", "bob.ns.cloudflare.com"],
});
// Devredilmiş alt bölge en özgül olanı kazanır
assert.equal((await findZone("a.b.ajans.com", resolverFor({ ns: { ...ns, "b.ajans.com": ["ns1.digitalocean.com"] } }))).zone, "b.ajans.com");
// .com.tr: com.tr kayıt defteri adına çıkılmaz
assert.deepEqual(await findZone("x.musteri.com.tr", resolverFor({})), { zone: "musteri.com.tr", nameservers: [] });
// Sorgu hatası
await assert.rejects(findZone("ajans.com", resolverFor({ fail: "ESERVFAIL" })), (e) => e instanceof DnsProviderError && e.code === "DNS_PROVIDER_LOOKUP_FAILED");

// Cloudflare
const r = resolverFor({ ns });
let result = await detectDnsProvider("https://www.Musteri1.ajans.com/", { resolver: r, env: {} });
assert.equal(result.domain, "musteri1.ajans.com");
assert.equal(result.zone, "ajans.com");
assert.equal(result.provider.id, "cloudflare");
assert.equal(result.provider.dashboardUrl, "https://dash.cloudflare.com/?to=/:account/ajans.com/dns");
assert.deepEqual(result.methods, ["CLOUDFLARE_TOKEN", "MANUAL"]);
assert.equal("domainConnect" in result && result.domainConnect, null);

// REGISTRAR_OWNED en başta (üst alan kaydı da sayılır), MANUAL daima son
result = await detectDnsProvider("musteri1.ajans.com", { resolver: r, registeredDomains: ["ajans.com"], env: {} });
assert.deepEqual(result.methods, ["REGISTRAR_OWNED", "CLOUDFLARE_TOKEN", "MANUAL"]);
result = await detectDnsProvider("evilajans.com", { resolver: resolverFor({ ns: { "evilajans.com": ["ns1.natrohost.com"] } }), registeredDomains: ["ajans.com"], env: {} });
assert.deepEqual(result.methods, ["MANUAL"]);
assert.equal(result.provider.id, "natro");

// Bilinmeyen sağlayıcı
result = await detectDnsProvider("ornek.com", { resolver: resolverFor({ ns: { "ornek.com": ["ns1.yandex.net"] } }), env: {} });
assert.equal(result.provider, null);
assert.deepEqual(result.methods, ["MANUAL"]);

// Domain Connect: kapalıyken gizli (keşif hiç denenmez), açıkken keşif başarılıysa görünür
const dcResolver = resolverFor({
  ns: { "ornek.com": ["ns1.domaincontrol.com"] },
  txt: { "_domainconnect.ornek.com": "api.dc-provider.net" }, a: { "api.dc-provider.net": ["93.184.216.34"] },
});
let fetched = 0;
const settingsFetch = async (url, init) => {
  fetched += 1;
  assert.equal(url, "https://api.dc-provider.net/v2/ornek.com/settings");
  assert.equal(init.redirect, "manual");
  return { ok: true, text: async () => JSON.stringify({ providerId: "dc", urlSyncUX: "https://sync.dc-provider.net", providerName: "DC" }) };
};
result = await detectDnsProvider("ornek.com", { resolver: dcResolver, fetch: settingsFetch, env: { DOMAIN_CONNECT_ENABLED: "false" } });
assert.deepEqual(result.methods, ["MANUAL"]);
assert.equal(fetched, 0);
result = await detectDnsProvider("ornek.com", { resolver: dcResolver, fetch: settingsFetch, env: { DOMAIN_CONNECT_ENABLED: "true" } });
assert.deepEqual(result.methods, ["DOMAIN_CONNECT", "MANUAL"]);
assert.equal(result.domainConnect.urlSyncUX, "https://sync.dc-provider.net");
// CNAME ile keşif
const cnameDc = resolverFor({ ns: { "ornek.com": ["ns1.domaincontrol.com"] }, cname: { "_domainconnect.ornek.com": "api.dc-provider.net" }, a: { "api.dc-provider.net": ["93.184.216.34"] } });
assert.ok((await detectDnsProvider("ornek.com", { resolver: cnameDc, fetch: settingsFetch, env: { DOMAIN_CONNECT_ENABLED: "true" } })).methods.includes("DOMAIN_CONNECT"));
// SSRF: iç adres / IP / iç ad reddedilir, fetch çağrılmaz
fetched = 0;
for (const value of ["127.0.0.1", "intranet.local", "metadata.internal", "internal.example.org"]) {
  const evil = resolverFor({ ns: { "ornek.com": ["ns1.domaincontrol.com"] }, txt: { "_domainconnect.ornek.com": value }, a: { "internal.example.org": ["10.0.0.5"] } });
  const out = await detectDnsProvider("ornek.com", { resolver: evil, fetch: settingsFetch, env: { DOMAIN_CONNECT_ENABLED: "true" } });
  assert.deepEqual(out.methods, ["MANUAL"], value);
}
assert.equal(fetched, 0);

// Domain Connect imzalı URL: imza ortak anahtarla doğrulanır
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const url = new URL(buildDomainConnectUrl({
  urlSyncUX: "https://sync.dc-provider.net/", serviceId: "hosting-subdomain", domain: "ajans.com", host: "musteri1",
  variables: { token: "deployvera-verification=a_b-c", target: "app.deployvera.app" }, groupIds: ["ownership", "subdomain"],
  redirectUri: "https://panel.deployvera.com/clientarea/domains", state: "DEPLOYMENT:abc", privateKey: pem.replace(/\n/g, "\\n"),
}));
assert.equal(url.pathname, "/v2/domainTemplates/providers/deployvera.com/services/hosting-subdomain/apply");
assert.equal(url.searchParams.get("key"), "_dck1");
assert.equal(url.searchParams.get("host"), "musteri1");
assert.equal(url.searchParams.get("groupId"), "ownership,subdomain");
const raw = url.search.slice(1);
const signedPart = raw.slice(0, raw.indexOf("&sig="));
assert.ok(crypto.createVerify("RSA-SHA256").update(signedPart).verify(publicKey, url.searchParams.get("sig"), "base64"));

// --- POST /dns/check çekirdeği ---
const TOKEN = "deployvera-verification=tok123";
const checkResolver = ({ txt = {}, cname = {}, a = {}, fail = null } = {}) => ({
  async resolveTxt(n) { if (fail) throw Object.assign(new Error("x"), { code: fail }); if (txt[n]) return txt[n].map((v) => [v]); throw enotfound(); },
  async resolveCname(n) { if (fail) throw Object.assign(new Error("x"), { code: fail }); if (cname[n]) return [cname[n]]; throw enotfound(); },
  async resolve4(n) { if (fail) throw Object.assign(new Error("x"), { code: fail }); if (a[n]) return a[n]; throw enotfound(); },
  async resolve6() { if (fail) throw Object.assign(new Error("x"), { code: fail }); throw enotfound(); },
});
const txtRow = { type: "TXT", name: "_deployvera.ajans.com", value: TOKEN, purpose: "OWNERSHIP" };
const subRows = [txtRow, { type: "CNAME", name: "app.ajans.com", value: "x.deployvera.app", purpose: "ROUTING" }];
const sub = { managedHost: "x.deployvera.app" };
const seenOf = (out) => out.records.map((r) => r.seen);

// TXT görüldü + CNAME yönlendirme → ready
let chk = await checkRecordsSeen(subRows, { ...sub, resolver: checkResolver({ txt: { "_deployvera.ajans.com": ["other", TOKEN] }, cname: { "app.ajans.com": "x.deployvera.app." } }) });
assert.deepEqual(seenOf(chk), [true, true]);
assert.equal(chk.ready, true);
// TXT görülmedi (yanlış değer), CNAME var → ready değil
chk = await checkRecordsSeen(subRows, { ...sub, resolver: checkResolver({ txt: { "_deployvera.ajans.com": ["wrong"] }, cname: { "app.ajans.com": "x.deployvera.app" } }) });
assert.deepEqual(seenOf(chk), [false, true]);
assert.equal(chk.ready, false);
// Apex A: hedefle aynı adrese çözülüyorsa tüm A/AAAA satırları görüldü
const apexRows = [txtRow,
  { type: "A", name: "ajans.com", value: "203.0.113.10", purpose: "ROUTING", note: "APEX_A_RECORD" },
  { type: "A", name: "ajans.com", value: "203.0.113.11", purpose: "ROUTING", note: "APEX_A_RECORD" },
  { type: "CNAME", name: "www.ajans.com", value: "x.deployvera.app", purpose: "ROUTING" }];
chk = await checkRecordsSeen(apexRows, { ...sub, resolver: checkResolver({ txt: { "_deployvera.ajans.com": [TOKEN] }, a: { "ajans.com": ["203.0.113.10"], "x.deployvera.app": ["203.0.113.10", "203.0.113.11"] }, cname: { "www.ajans.com": "x.deployvera.app" } }) });
assert.deepEqual(seenOf(chk), [true, true, true, true]);
chk = await checkRecordsSeen(apexRows, { ...sub, resolver: checkResolver({ txt: { "_deployvera.ajans.com": [TOKEN] }, a: { "x.deployvera.app": ["203.0.113.10"] } }) });
assert.deepEqual(seenOf(chk), [true, false, false, false]);
// Devralınan sahiplik: TXT satırı yok, yalnız yönlendirme
chk = await checkRecordsSeen([subRows[1]], { ...sub, resolver: checkResolver({ cname: { "app.ajans.com": "x.deployvera.app" } }) });
assert.equal(chk.records.length, 1);
assert.equal(chk.ready, true);
// Joker: rastgele etiket edge hedefine çözülüyor mu
const wild = { type: "CNAME", name: "*.ajans.com", value: "edge.deployvera.app", purpose: "ROUTING", note: "WILDCARD" };
chk = await checkRecordsSeen([wild], { randomHex: () => "deadbeef", resolver: checkResolver({ cname: { "dv-deadbeef.ajans.com": "edge.deployvera.app" } }) });
assert.equal(chk.records[0].seen, true);
chk = await checkRecordsSeen([wild], { randomHex: () => "deadbeef", resolver: checkResolver({}) });
assert.equal(chk.records[0].seen, false);
// Çözümleme tamamen kapalı → DNS_PROVIDER_LOOKUP_FAILED; kısmi hata 5xx değil
await assert.rejects(checkRecordsSeen(subRows, { ...sub, resolver: checkResolver({ fail: "ESERVFAIL" }) }), (e) => e.code === "DNS_PROVIDER_LOOKUP_FAILED");
chk = await checkRecordsSeen(subRows, { ...sub, resolver: { ...checkResolver({ cname: { "app.ajans.com": "x.deployvera.app" } }), async resolveTxt() { throw Object.assign(new Error("x"), { code: "ETIMEOUT" }); } } });
assert.deepEqual(seenOf(chk), [false, true]);

console.log("dns-providers smoke OK");

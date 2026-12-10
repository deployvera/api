import assert from "node:assert/strict";
import { deriveFqdnState, publicDomainChange, isInternalPublicHost, internalStaleCustomDomain, PUBLIC_EXPOSURE_GRACE_MS } from "./coolify-reconcile.js";
import { workspaceBrokerConfigured } from "./workspace-capability.js";

const env = { INTERNAL_MODE: "true", INTERNAL_APP_BASE_DOMAIN: "192.168.10.47.sslip.io", INTERNAL_PUBLIC_APP_BASE_DOMAIN: "ea.acme.example" };
const app = (fqdn) => ({ fqdn });
const internal = (fqdn, extra = {}) => deriveFqdnState(app(fqdn), { internal: true, env, ...extra });

// Doğrulanmış Workspace durumu (demoapp): dış adres ilk sırada, iç sslip adresi ikinci.
{
  const state = internal("https://demoapp.ea.acme.example,http://demoapp.192.168.10.47.sslip.io");
  assert.equal(state.publicDomain, "demoapp.ea.acme.example");
  assert.equal(state.domain, "http://demoapp.192.168.10.47.sslip.io", "iç adres dış adresin önüne geçmeli");
  assert.equal(state.customDomain, null, "Workspace'de özel alan adı keşfedilmez");
}
// Canlı Workspace kayması: DB `domain` dış adresi tutuyor, `public_domain` NULL. Gerçek taban alan adlarıyla.
{
  const live = { INTERNAL_APP_BASE_DOMAIN: "ws.acme.example", INTERNAL_PUBLIC_APP_BASE_DOMAIN: "ea.acme.example" };
  const state = deriveFqdnState(app("https://demoapp.ea.acme.example,http://demoapp.192.168.10.47.sslip.io"), { internal: true, env: live, currentDomain: "https://demoapp.ea.acme.example" });
  assert.equal(state.domain, "http://demoapp.192.168.10.47.sslip.io");
  assert.equal(state.publicDomain, "demoapp.ea.acme.example");
  assert.equal(state.customDomain, null);
  assert.deepEqual(publicDomainChange({ domain: "https://demoapp.ea.acme.example", public_domain: null }, state.publicDomain), { set: "demoapp.ea.acme.example" });
  // Yalnız dış adres varsa `domain` boşaltılmaz (undefined = dokunma)
  assert.equal(deriveFqdnState(app("https://demoapp.ea.acme.example"), { internal: true, env: live }).domain, undefined);
  // Yalnız iç sslip adresi (farklı IP'ler): iç adres, dış yok
  for (const ip of ["192.168.51.92", "192.168.10.43", "192.168.10.171"]) {
    const internal = deriveFqdnState(app(`http://x.${ip}.sslip.io`), { internal: true, env: live });
    assert.equal(internal.domain, `http://x.${ip}.sslip.io`);
    assert.equal(internal.publicDomain, null);
  }
  // Boş fqdn: hiçbir şey türetilmez
  assert.equal(deriveFqdnState(app(""), { internal: true, env: live }).domain, undefined);
  // Eski keşfin yazdığı sahte custom_domain temizlenir; gerçek olmayan adrese dokunulmaz
  assert.equal(internalStaleCustomDomain({ custom_domain: "demoapp.192.168.10.47.sslip.io" }, state), true);
  assert.equal(internalStaleCustomDomain({ custom_domain: "unrelated.example.com" }, state), false);
  assert.equal(internalStaleCustomDomain({ custom_domain: null }, state), false);
}
// Dış adres yok
assert.equal(internal("http://erp.192.168.10.47.sslip.io").publicDomain, null);
assert.equal(internal("").publicDomain, null);
assert.equal(internal(undefined).domain, undefined);
// Birden çok dış adres: ilki; yalnız dış adres varsa iç alan değişmez (undefined)
assert.equal(internal("http://a.192.168.10.47.sslip.io,https://x.ea.acme.example,https://y.ea.acme.example").publicDomain, "x.ea.acme.example");
assert.equal(internal("https://only.ea.acme.example").domain, undefined);
// Sondaki eğik çizgi, büyük harf, http/https
assert.equal(internal("HTTP://demoapp.EA.acme.example/, http://i.192.168.10.47.sslip.io/").publicDomain, "demoapp.ea.acme.example");
assert.equal(internal("http://demoapp.ea.acme.example").publicDomain, "demoapp.ea.acme.example");
assert.equal(internal("http://i.192.168.10.47.sslip.io/").domain, "http://i.192.168.10.47.sslip.io");
// Başka alan adı dış ağ sayılmaz; taban adın kendisi de değil
assert.equal(internal("http://x.other.example.com").publicDomain, null);
assert.equal(internal("https://ea.acme.example").publicDomain, null);
assert.equal(internal("https://evilea.acme.example.attacker.io").publicDomain, null);
// Geçersiz sağlayıcı verisi yok sayılır
assert.equal(internal("not a url, javascript:alert(1)").publicDomain, null);
// Varsayılan dış taban app.acme.example
assert.equal(deriveFqdnState(app("https://a.app.acme.example"), { internal: true, env: {} }).publicDomain, "a.app.acme.example");
// İç taban dış tabanın alt alanıysa iç adres asla dış sayılmaz
assert.equal(isInternalPublicHost("a.ws.acme.example", { INTERNAL_APP_BASE_DOMAIN: "ws.acme.example", INTERNAL_PUBLIC_APP_BASE_DOMAIN: "acme.example" }), false);
assert.equal(isInternalPublicHost("a.ea.acme.example", { INTERNAL_APP_BASE_DOMAIN: "ws.acme.example", INTERNAL_PUBLIC_APP_BASE_DOMAIN: "acme.example" }), true);
// PRIVATE: hiçbir şey türetilmez
{
  const state = internal("https://p.ea.acme.example", { exposure: "PRIVATE" });
  assert.equal(state.publicDomain, undefined);
  assert.equal(state.domain, undefined);
}

// Üretim: dış ağ kavramı yok, birincil adres ilk adres, özel alan adı keşfi eskisi gibi
{
  const prod = (fqdn, extra = {}) => deriveFqdnState(app(fqdn), { env, currentDomain: "https://acme.apps.deployvera.com", ...extra });
  const plain = prod("https://acme.apps.deployvera.com");
  assert.equal(plain.publicDomain, undefined);
  assert.equal(plain.customDomain, null);
  assert.equal(plain.domain, "https://acme.apps.deployvera.com");
  const custom = prod("https://acme.apps.deployvera.com,https://shop.example.com,https://www.shop.example.com/");
  assert.equal(custom.customDomain, "shop.example.com");
  assert.equal(custom.customDomainWww, true);
  assert.equal(prod("https://acme.apps.deployvera.com,https://shop.example.com").customDomainWww, false);
  // www'li yönetilen ad özel alan adı sayılmaz
  assert.equal(prod("https://acme.apps.deployvera.com,https://www.acme.apps.deployvera.com").customDomain, null);
  // Panelde özel alan adı zaten varsa keşif yapılmaz
  assert.equal(prod("https://acme.apps.deployvera.com,https://shop.example.com", { hasCustomDomain: true }).customDomain, null);
  // Normalleştirici uygulanır
  assert.equal(prod("https://acme.apps.deployvera.com,https://Shop.Example.com", { normalizeHost: (h) => `n:${h}` }).customDomain, "n:shop.example.com");
  // PRIVATE üretim uygulaması alan adı içe aktarmaz
  assert.equal(prod("https://x.example.com", { exposure: "PRIVATE" }).customDomain, null);
}

// Fark: Coolify kazanır; yeni açılmış kayıt (grace) silinmez
const now = Date.now();
assert.equal(publicDomainChange({ public_domain: null }, "demoapp.ea.acme.example").set, "demoapp.ea.acme.example");
assert.equal(publicDomainChange({ public_domain: "demoapp.ea.acme.example" }, "demoapp.ea.acme.example"), null);
assert.equal(publicDomainChange({ public_domain: "a.ea.acme.example" }, "b.ea.acme.example").set, "b.ea.acme.example");
assert.equal(publicDomainChange({ public_domain: null }, null), null);
assert.equal(publicDomainChange({ public_domain: "a.ea.acme.example" }, undefined), null, "yönetilmeyen alan (üretim)");
assert.deepEqual(publicDomainChange({ public_domain: "a.ea.acme.example", public_exposed_at: new Date(now - 3600_000).toISOString() }, null, { now }), { clear: true });
assert.equal(publicDomainChange({ public_domain: "a.ea.acme.example", public_exposed_at: new Date(now - 1000).toISOString() }, null, { now }), null);
assert.deepEqual(publicDomainChange({ public_domain: "a.ea.acme.example", public_exposed_at: new Date(now - PUBLIC_EXPOSURE_GRACE_MS - 1).toISOString() }, null, { now }), { clear: true });
assert.deepEqual(publicDomainChange({ public_domain: "a.ea.acme.example", public_exposed_at: null }, null, { now }), { clear: true });

// Çalışma alanı aracısı yetenek işareti: workspaceAction ile aynı koşul
assert.equal(workspaceBrokerConfigured({}), false);
assert.equal(workspaceBrokerConfigured({ WORKSPACE_BROKER_URL: "https://b.invalid", WORKSPACE_BROKER_SECRET: "s" }), false, "CA yoksa kapalı");
assert.equal(workspaceBrokerConfigured({ WORKSPACE_BROKER_URL: "http://b.invalid", WORKSPACE_BROKER_SECRET: "s", WORKSPACE_BROKER_CA: "ca" }), false, "https şart");
assert.equal(workspaceBrokerConfigured({ WORKSPACE_BROKER_URL: "not a url", WORKSPACE_BROKER_SECRET: "s", WORKSPACE_BROKER_CA: "ca" }), false);
assert.equal(workspaceBrokerConfigured({ WORKSPACE_BROKER_URL: "https://b.invalid", WORKSPACE_BROKER_SECRET: "s", WORKSPACE_BROKER_CA: "ca" }), true);

console.log("PASS coolify drift derivation (Internal public host, prod custom domain, change guards) and workspace capability flag");

// Canlı Workspace 2026-12-10: iç ve dış taban AYNI (ea.acme.example, herkese açık joker DNS). Adres gerçekten internette: dış sayılır.
{
  const same = { INTERNAL_APP_BASE_DOMAIN: "ea.acme.example", INTERNAL_PUBLIC_APP_BASE_DOMAIN: "ea.acme.example" };
  const state = deriveFqdnState(app("https://demoapp.ea.acme.example,http://demoapp.192.168.10.47.sslip.io"), { internal: true, env: same });
  assert.equal(state.publicDomain, "demoapp.ea.acme.example", "aynı tabanda ea.acme.example adresi dış ağdır");
  assert.equal(state.domain, "http://demoapp.192.168.10.47.sslip.io");
  const sub = { INTERNAL_APP_BASE_DOMAIN: "lan.ea.acme.example", INTERNAL_PUBLIC_APP_BASE_DOMAIN: "ea.acme.example" };
  const internalOnly = deriveFqdnState(app("https://demoapp.lan.ea.acme.example"), { internal: true, env: sub });
  assert.equal(internalOnly.publicDomain, null, "katı alt alan iç taban dış sayılmaz");
  console.log("✓ aynı iç/dış taban: ea.acme.example adresi dış ağ; katı alt alan iç taban iç kalır");
}

import assert from "node:assert/strict";
import {
  internalSlug, chooseAppLabel, previewAppLabel, takenLabels, internalDefaultAppDomain, planShortNames,
  internalAppBaseDomain, internalAppScheme, forgetAssignedLabelsForTest,
} from "./internal-app-host.js";

const on = { INTERNAL_MODE: "true", INTERNAL_APP_BASE_DOMAIN: "ws.acme.example" };

// Türkçe harf çevirisi, karakter kümesi, uzunluk
assert.equal(internalSlug("ERP API"), "erp-api");
assert.equal(internalSlug("Çağrı Ğüneş İşlem Öğrenci"), "cagri-gunes-islem-ogrenci");
assert.equal(internalSlug("  --Iğdır__Şube!! "), "igdir-sube");
assert.equal(internalSlug("!!!"), "");
assert.equal(internalSlug("a".repeat(60)).length, 40);
assert.ok(!internalSlug(`${"a".repeat(39)} b`).endsWith("-"));
assert.match(internalSlug("Ünlü Ürün/ç ş@#"), /^[a-z0-9-]+$/);

// İlk uygulama proje adı; sonrakiler proje-uygulama; öneki tekrarlama
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "erp-backend", firstApp: true }), "erp-api");
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "web" }), "erp-api-web");
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "worker" }), "erp-api-worker");
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "ERP API Worker" }), "erp-api-worker");
assert.equal(chooseAppLabel({ projectName: "", appName: "Stok Takip", firstApp: true }), "stok-takip");
assert.equal(chooseAppLabel({ projectName: "", appName: "" }), "app");

// Çakışma: -2, -3 ...
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "x", firstApp: true, taken: new Set(["erp-api"]) }), "erp-api-2");
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "x", firstApp: true, taken: new Set(["erp-api", "erp-api-2"]) }), "erp-api-3");
assert.equal(chooseAppLabel({ projectName: "ERP API", appName: "erp-api", taken: new Set(["erp-api"]) }), "erp-api-2");

// Ayrılmış etiketler hiç verilmez
for (const word of ["workspace", "api", "panel", "www", "admin", "mail", "coolify", "traefik"]) {
  const label = chooseAppLabel({ projectName: word, appName: "x", firstApp: true });
  assert.notEqual(label, word, word);
  assert.equal(label, `${word}-app`);
}

// Uzunluk sınırı çakışma sonekiyle de korunur
const longName = "a".repeat(50);
const first = chooseAppLabel({ projectName: longName, appName: "x", firstApp: true });
assert.equal(first.length, 40);
const second = chooseAppLabel({ projectName: longName, appName: "x", firstApp: true, taken: new Set([first]) });
assert.equal(second.length, 40);
assert.ok(second.endsWith("-2"));

// Önizleme etiketi
assert.equal(previewAppLabel("erp-api", 12), "erp-api-pr12");
assert.throws(() => previewAppLabel("erp-api", 0));

// Mevcut adreslerden etiket kümesi
const taken = takenLabels(["http://a.ws.acme.example", "https://b.ws.acme.example:3000/x, c.example.com", null, "x.nud9.192.168.1.1.sslip.io"], "ws.acme.example");
assert.deepEqual([...taken].sort(), ["a", "b"]);

// Ortam: taban ve şema
assert.equal(internalAppBaseDomain({ INTERNAL_APP_BASE_DOMAIN: " https://ws.acme.example/ " }), "ws.acme.example");
assert.equal(internalAppBaseDomain({}), null);
assert.equal(internalAppScheme({}), "http");
assert.equal(internalAppScheme({ INTERNAL_APP_SCHEME: "HTTPS" }), "https");

// Tanımsız env ya da Internal kipi kapalı = eski davranış (null)
forgetAssignedLabelsForTest();
assert.equal(internalDefaultAppDomain({ projectName: "ERP API", appName: "web", firstApp: true, env: { INTERNAL_MODE: "true" } }), null);
assert.equal(internalDefaultAppDomain({ projectName: "ERP API", appName: "web", firstApp: true, env: { INTERNAL_APP_BASE_DOMAIN: "ws.acme.example" } }), null);

// Açıkken: adres, şema, aynı süreçte ardışık çakışma
assert.equal(internalDefaultAppDomain({ projectName: "ERP API", appName: "web", firstApp: true, env: on }), "http://erp-api.ws.acme.example");
assert.equal(internalDefaultAppDomain({ projectName: "ERP API", appName: "web", firstApp: true, env: on }), "http://erp-api-2.ws.acme.example");
forgetAssignedLabelsForTest();
assert.equal(
  internalDefaultAppDomain({ projectName: "ERP API", appName: "web", env: { ...on, INTERNAL_APP_BASE_DOMAIN: "192.168.10.47.sslip.io", INTERNAL_APP_SCHEME: "https" }, existingHosts: ["https://nud9zt.192.168.10.47.sslip.io"] }),
  "https://erp-api-web.192.168.10.47.sslip.io",
);
forgetAssignedLabelsForTest();

// Toplu plan: her servisin en eskisi proje adını alır; kısa olanlar atlanır
const plan = planShortNames([
  { id: 1, serviceId: "s1", projectName: "ERP API", name: "backend-ab12cd", domain: "http://nud9zt.192.168.51.92.sslip.io" },
  { id: 2, serviceId: "s1", projectName: "ERP API", name: "web", domain: "http://k3k.192.168.51.92.sslip.io" },
  { id: 3, serviceId: "s2", projectName: "ERP API", name: "x", domain: "http://z.192.168.51.92.sslip.io" },
  { id: 4, serviceId: "s3", projectName: "Zaten", name: "x", domain: "http://zaten.ws.acme.example" },
], { env: on });
assert.deepEqual(plan.map((p) => p.to), [
  "http://erp-api.ws.acme.example", "http://erp-api-web.ws.acme.example", "http://erp-api-2.ws.acme.example",
]);
assert.equal(plan[0].from, "http://nud9zt.192.168.51.92.sslip.io");
assert.throws(() => planShortNames([], { env: {} }));

console.log("internal-app-host smoke ok");

// managedDomainFor: genel kip https, Internal kipinde INTERNAL_APP_SCHEME (varsayılan http)
{
  const { managedDomainFor } = await import("./coolify.js");
  const ambient = { mode: process.env.INTERNAL_MODE, scheme: process.env.INTERNAL_APP_SCHEME };
  process.env.INTERNAL_MODE = "false"; delete process.env.INTERNAL_APP_SCHEME; // outcome must not depend on the ambient env
  assert.equal(managedDomainFor("x", "apps.example.com"), "https://x.apps.example.com");
  process.env.INTERNAL_MODE = "true";
  assert.equal(managedDomainFor("x", "lan.example"), "http://x.lan.example");
  process.env.INTERNAL_APP_SCHEME = "https";
  assert.equal(managedDomainFor("x", "lan.example"), "https://x.lan.example");
  for (const [key, value] of [["INTERNAL_MODE", ambient.mode], ["INTERNAL_APP_SCHEME", ambient.scheme]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

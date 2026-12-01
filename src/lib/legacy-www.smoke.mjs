import assert from "node:assert/strict";
import { selectLegacyWwwFixes, wwwHasNoDns } from "./legacy-www.js";

const err = (code) => Object.assign(new Error(code), { code });
// records: host -> { resolve4?, resolve6?, resolveCname?, fail? }
const fake = (records) => Object.fromEntries(["resolve4", "resolve6", "resolveCname"].map((method) => [
  method,
  async (host) => {
    const entry = records[host] ?? {};
    if (entry.fail) throw err(entry.fail);
    if (!entry[method]) throw err("ENODATA");
    return entry[method];
  },
]));

const rows = [
  { id: 1, custom_domain: "altco.acme.example", custom_domain_www: true },        // alt alan, www yok -> seçilir
  { id: 2, custom_domain: "example.com", custom_domain_www: true },              // apex -> dokunulmaz
  { id: 3, custom_domain: "shop.example.org", custom_domain_www: true },         // www çözülüyor -> dokunulmaz
  { id: 4, custom_domain: "app.example.net", custom_domain_www: false },         // zaten kapalı
  { id: 5, custom_domain: "x.example.io", custom_domain_www: true },             // CNAME ile çözülüyor
  { id: 6, custom_domain: "y.example.dev", custom_domain_www: true },            // DNS belirsiz (SERVFAIL) -> dokunulmaz
  { id: 7, custom_domain: "example.com.tr", custom_domain_www: true },      // iki seviyeli ek: apex -> dokunulmaz
  { id: 8, custom_domain: "a.example.com.tr", custom_domain_www: true },    // alt alan, www yok -> seçilir
  { id: 9, custom_domain: null, custom_domain_www: true },
];
const resolver = fake({
  "www.shop.example.org": { resolve4: ["1.2.3.4"] },
  "www.x.example.io": { resolveCname: ["target.example.io"] },
  "www.y.example.dev": { fail: "ESERVFAIL" },
  "www.altco.acme.example": { fail: "ENOTFOUND" },
});
const picked = (await selectLegacyWwwFixes(rows, resolver)).map((row) => row.id);
assert.deepEqual(picked, [1, 8]);
assert.equal(await wwwHasNoDns("y.example.dev", resolver), null);
assert.equal(await wwwHasNoDns("shop.example.org", resolver), false);
console.log("✓ legacy www selection (apex / resolving www / unknown DNS are never touched)");

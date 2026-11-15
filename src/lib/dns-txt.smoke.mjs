import assert from "node:assert/strict";
import { normalizeTxtValue, txtValueMatches } from "./dns-txt.js";
import { verifyCustomDomainOwnership } from "./custom-domains.js";
import { checkRecordsSeen } from "./dns-check.js";

const T = "deployvera-verify=abc123DEF";
const ok = [
  T, [T], `"${T}"`, `""${T}""`, `  ${T}\n`, ` " ${T} " `, `“${T}”`, `‘${T}’`,
  [`"deployvera-verify=abc`, `123DEF"`], [`deployvera-verify=abc`, `123DEF`],
  `"deployvera-verify=abc" "123DEF"`, [`"deployvera-verify=abc" "123DEF"`], `"deployvera-verify=abc""123DEF"`,
];
for (const raw of ok) assert.ok(txtValueMatches(raw, T), JSON.stringify(raw));
assert.ok(txtValueMatches(`"${T}"`, `"${T}"`), "both sides normalized");
for (const raw of [`x ${T}`, `${T} x`, `"${T}x"`, `"v=spf1 ${T}"`, "deployvera-verify=ABC123def", `"other"`, "", `""`])
  assert.ok(!txtValueMatches(raw, T), JSON.stringify(raw));
assert.ok(!txtValueMatches("", ""), "empty expected never matches");
assert.equal(normalizeTxtValue([`"a"`]), "a");

const resolverFor = (rows) => ({ async resolveTxt() { return rows; } });
await verifyCustomDomainOwnership("example.com", T, resolverFor([[`"${T}"`]]));
await assert.rejects(verifyCustomDomainOwnership("example.com", T, resolverFor([[`prefix ${T}`]])), (e) => e.code === "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY");
await assert.rejects(verifyCustomDomainOwnership("example.com", T, resolverFor([[`"other"`]])), (e) => e.code === "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY");

const seen = await checkRecordsSeen([{ type: "TXT", name: "_deployvera.example.com", value: T }], { managedHost: "app.x", resolver: resolverFor([[`"${T}"`]]) });
assert.equal(seen.records?.[0]?.seen ?? seen[0]?.seen, true);
console.log("dns txt smoke tests passed");

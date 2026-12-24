import assert from "node:assert/strict";
import {
  CustomDomainError,
  buildCustomDomainRecords,
  checkCustomDomainRouting,
  customDomainUrls,
  isLikelyApex,
  normalizeCustomDomain,
  verifyCustomDomainDns,
  verifyCustomDomainOwnership,
} from "./custom-domains.js";

assert.equal(normalizeCustomDomain(" Example.COM "), "example.com");
assert.equal(normalizeCustomDomain("https://www.Example.com/"), "example.com");
assert.deepEqual(
  customDomainUrls("example.com", "https://app.deployvera.app"),
  ["https://app.deployvera.app", "https://example.com", "https://www.example.com"],
);

for (const value of ["localhost", "127.0.0.1", "example.com/path", "*.example.com", "https://a.com:8443"]) {
  assert.throws(() => normalizeCustomDomain(value), CustomDomainError);
}

const cnameResolver = {
  async resolveCname(host) {
    if (["example.com", "www.example.com"].includes(host)) return ["app.deployvera.app."];
    return [];
  },
  async resolve4() { return []; },
  async resolve6() { return []; },
};
assert.deepEqual(
  await verifyCustomDomainDns("example.com", "https://app.deployvera.app", cnameResolver),
  {
    canonical: "example.com",
    target: "app.deployvera.app",
    names: ["example.com", "www.example.com"],
  },
);

const addressResolver = {
  async resolveCname() { return []; },
  async resolve4(host) { return host === "missing.example.com" ? [] : ["203.0.113.10"]; },
  async resolve6() { return []; },
};
await verifyCustomDomainDns("example.com", "https://app.deployvera.app", addressResolver);

await assert.rejects(
  verifyCustomDomainDns("missing.example.com", "https://app.deployvera.app", addressResolver),
  (error) => error.code === "CUSTOM_DOMAIN_DNS_NOT_READY" && error.message.includes("missing.example.com"),
);

const txtResolver = {
  async resolveTxt(name) {
    assert.equal(name, "_deployvera.example.com");
    return [["deployvera-verification=", "correct-token"], ["other=value"]];
  },
};

await verifyCustomDomainOwnership(
  "example.com",
  "deployvera-verification=correct-token",
  txtResolver,
);

await assert.rejects(
  verifyCustomDomainOwnership("example.com", "deployvera-verification=wrong", txtResolver),
  (error) => error instanceof CustomDomainError && error.code === "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY",
);

// isLikelyApex
for (const apex of ["example.com", "example.com.tr", "example.co.uk", "foo.org.tr"]) assert.equal(isLikelyApex(apex), true, apex);
for (const sub of ["api.example.com", "a.b.example.com", "api.example.com.tr", "localhost", ""]) assert.equal(isLikelyApex(sub), false, sub);

// customDomainUrls with/without www
assert.deepEqual(
  customDomainUrls("api.example.com", "https://app.deployvera.app/", { includeWww: false }),
  ["https://app.deployvera.app", "https://api.example.com"],
);
assert.deepEqual(
  customDomainUrls("example.com", "https://app.deployvera.app", { includeWww: true }),
  ["https://app.deployvera.app", "https://example.com", "https://www.example.com"],
);

// records builder
const recordResolver = {
  async resolve4(host) { assert.equal(host, "app.deployvera.app"); return ["203.0.113.10"]; },
  async resolve6() { return ["2001:db8::10"]; },
};
assert.deepEqual(
  await buildCustomDomainRecords({
    domain: "example.com", includeWww: true, token: "tok", managedDomain: "https://app.deployvera.app", resolver: recordResolver,
  }),
  [
    { type: "TXT", name: "_deployvera.example.com", value: "tok", purpose: "OWNERSHIP" },
    { type: "A", name: "example.com", value: "203.0.113.10", purpose: "ROUTING", note: "APEX_A_RECORD" },
    { type: "AAAA", name: "example.com", value: "2001:db8::10", purpose: "ROUTING", note: "APEX_A_RECORD" },
    { type: "CNAME", name: "www.example.com", value: "app.deployvera.app", purpose: "ROUTING" },
  ],
);
assert.deepEqual(
  await buildCustomDomainRecords({
    domain: "api.example.com", includeWww: false, token: "tok", managedDomain: "https://app.deployvera.app", resolver: recordResolver,
  }),
  [
    { type: "TXT", name: "_deployvera.api.example.com", value: "tok", purpose: "OWNERSHIP" },
    { type: "CNAME", name: "api.example.com", value: "app.deployvera.app", purpose: "ROUTING" },
  ],
);

// DNS verify without www: only the apex must point at the target
const apexOnlyResolver = {
  async resolveCname(host) { return host === "api.example.com" ? ["app.deployvera.app."] : []; },
  async resolve4() { return []; },
  async resolve6() { return []; },
};
assert.deepEqual(
  await verifyCustomDomainDns("api.example.com", "https://app.deployvera.app", apexOnlyResolver, { includeWww: false }),
  { canonical: "api.example.com", target: "app.deployvera.app", names: ["api.example.com"] },
);
await assert.rejects(
  verifyCustomDomainDns("api.example.com", "https://app.deployvera.app", apexOnlyResolver),
  (error) => error.code === "CUSTOM_DOMAIN_DNS_NOT_READY" && error.message.includes("www.api.example.com"),
);
const routing = await checkCustomDomainRouting("api.example.com", "https://app.deployvera.app", apexOnlyResolver, { includeWww: true });
assert.deepEqual(routing.checks, [
  { hostname: "api.example.com", pointsToTarget: true },
  { hostname: "www.api.example.com", pointsToTarget: false },
]);

console.log("custom domain smoke tests passed");

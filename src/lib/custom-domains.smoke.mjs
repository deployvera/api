import assert from "node:assert/strict";
import {
  CustomDomainError,
  customDomainUrls,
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

console.log("custom domain smoke tests passed");

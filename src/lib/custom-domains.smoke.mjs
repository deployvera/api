import assert from "node:assert/strict";
import {
  CustomDomainError,
  customDomainUrls,
  normalizeCustomDomain,
  verifyCustomDomainDns,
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

console.log("custom domain smoke tests passed");

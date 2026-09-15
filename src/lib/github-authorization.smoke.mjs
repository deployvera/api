import assert from "node:assert/strict";

const request = grantRevocationRequest("client/id", "secret", "token");
assert.equal(request.url, "https://api.github.com/applications/client%2Fid/grant");
assert.equal(request.options.method, "DELETE");
assert.deepEqual(JSON.parse(request.options.body), { access_token: "token" });
assert.equal(
  Buffer.from(request.options.headers.Authorization.slice("Basic ".length), "base64").toString(),
  "client/id:secret",
);
assert.throws(() => grantRevocationRequest("client", "", "token"), TypeError);

console.log("✓ GitHub authorization revocation request smoke test passed");

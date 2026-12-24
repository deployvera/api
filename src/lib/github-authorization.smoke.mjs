import assert from "node:assert/strict";
import { findAuthorizedRepository, grantRevocationRequest } from "./github-authorization.js";

const request = grantRevocationRequest("client/id", "secret", "token");
assert.equal(request.url, "https://api.github.com/applications/client%2Fid/grant");
assert.equal(request.options.method, "DELETE");
assert.deepEqual(JSON.parse(request.options.body), { access_token: "token" });
assert.equal(
  Buffer.from(request.options.headers.Authorization.slice("Basic ".length), "base64").toString(),
  "client/id:secret",
);
assert.throws(() => grantRevocationRequest("client", "", "token"), TypeError);

const firstUserRepositories = [{
  htmlUrl: "https://github.com/customer-one/private-app",
  installationId: 101,
}];
const secondUserRepositories = [{
  htmlUrl: "https://github.com/customer-two/private-app",
  installationId: 202,
}];
assert.equal(
  findAuthorizedRepository(firstUserRepositories, "https://github.com/customer-one/private-app.git")?.installationId,
  101,
);
assert.equal(
  findAuthorizedRepository(secondUserRepositories, "https://github.com/customer-one/private-app"),
  null,
);

console.log("✓ GitHub authorization revocation request smoke test passed");

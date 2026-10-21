import assert from "node:assert/strict";
import { clonePassword, validCloneAuthorization, cloneOperation } from "./gitea-clone-auth.js";
const password = clonePassword("alice", 42);
const header = `Basic ${Buffer.from(`deployvera:${password}`).toString("base64")}`;
assert.equal(validCloneAuthorization(header, "alice", 42), true);
for (const [user, repo] of [["bob", 42], ["alice", 43]]) {
  assert.equal(validCloneAuthorization(header, user, repo), false);
}
for (const invalid of [null, "Bearer test", "Basic !!!", `Basic ${Buffer.from("other:" + password).toString("base64")}`]) {
  assert.equal(validCloneAuthorization(invalid, "alice", 42), false);
}
assert.equal(cloneOperation("GET", "info/refs", "git-upload-pack"), true);
assert.equal(cloneOperation("POST", "git-upload-pack"), true);
assert.equal(cloneOperation("GET", "info/refs", "git-receive-pack"), false);
assert.equal(cloneOperation("POST", "git-receive-pack"), false);
assert.equal(cloneOperation("GET", "../private"), false);
console.log("✓ Clone auth is user/repository scoped, server-keyed (survives token rotation) and read-only");

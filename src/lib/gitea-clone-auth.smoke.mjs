import assert from "node:assert/strict";
import { clonePassword, validCloneAuthorization, cloneOperation } from "./gitea-clone-auth.js";
const header = `Basic ${Buffer.from(`deployvera:${password}`).toString("base64")}`;
}
for (const invalid of [null, "Bearer test", "Basic !!!", `Basic ${Buffer.from("other:" + password).toString("base64")}`]) {
}
assert.equal(cloneOperation("GET", "info/refs", "git-upload-pack"), true);
assert.equal(cloneOperation("POST", "git-upload-pack"), true);
assert.equal(cloneOperation("GET", "info/refs", "git-receive-pack"), false);
assert.equal(cloneOperation("POST", "git-receive-pack"), false);
assert.equal(cloneOperation("GET", "../private"), false);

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
// Bulgu C: geçersiz klon kimlik bilgisi, validToken (DB/OAuth yenileme) çalışmadan genel 403'e (GITEA_REPO_FORBIDDEN) döner.
const { cloneRepository, GiteaOAuthError } = await import("./gitea-oauth.js");
for (const bad of [undefined, "Bearer x", `Basic ${Buffer.from("deployvera:wrong").toString("base64")}`, header]) {
  const userId = bad === header ? "bob" : "alice"; // geçerli başlık başka kullanıcıya ait
  await assert.rejects(
    cloneRepository(userId, 42, bad, "info/refs", { method: "GET" }),
    (error) => error instanceof GiteaOAuthError && error.code === "GITEA_REPO_FORBIDDEN",
  );
}
const src = (await import("node:fs")).readFileSync(new URL("./gitea-oauth.js", import.meta.url), "utf8");
const body = src.slice(src.indexOf("export async function cloneRepository"));
assert.ok(body.indexOf("validCloneAuthorization(authorization") < body.indexOf("await validToken(userId)"), "klon kimlik bilgisi validToken'dan önce denetlenir");
console.log("✓ Clone auth is user/repository scoped, server-keyed (survives token rotation) and read-only");
process.exit(0);

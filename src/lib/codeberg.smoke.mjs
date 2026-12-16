import assert from "node:assert/strict";
import { normalizeRepositoryUrl } from "./repository-url.js";
import * as codeberg from "./codeberg.js";

// Adres: codeberg.org kabul edilir, owner/repo biçimine indirgenir; alt grup ve port reddedilir.
assert.equal(normalizeRepositoryUrl("https://codeberg.org/Ali/site.git"), "https://codeberg.org/Ali/site");
for (const bad of ["https://codeberg.org/a/b/c", "https://codeberg.org:8443/a/b", "http://codeberg.org/a/b", "https://codeberg.org/a"]) {
  assert.throws(() => normalizeRepositoryUrl(bad), bad);
}
assert.throws(() => normalizeRepositoryUrl("https://notabug.org/a/b"), /desteklenen/);
console.log("✓ codeberg.org URL'leri owner/repo olarak kabul ediliyor");

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const routes = {
  "/repos/ali/site": json(200, { private: false, default_branch: "trunk" }),
  "/repos/ali/gizli": json(200, { private: true }),
  "/repos/ali/site/branches/trunk": json(200, { commit: { id: "a".repeat(40) } }),
  [`/repos/ali/site/git/trees/${"a".repeat(40)}?per_page=500`]: json(200, { tree: [
    { path: "package.json", type: "blob", sha: "b1", size: 30 },
    { path: "src", type: "tree", sha: "t1" },
    { path: "huge.bin", type: "blob", sha: "b2", size: 9_000_000 },
  ] }),
  "/repos/ali/site/git/blobs/b1": json(200, { encoding: "base64", content: Buffer.from('{"name":"site","scripts":{"start":"node x"}}').toString("base64") }),
};
const fetchImpl = async (url) => routes[url.replace("https://codeberg.org/api/v1", "")] ?? json(404, null);
const options = { fetchImpl };

assert.equal((await codeberg.assertPublicRepository("https://codeberg.org/ali/site", options)).defaultBranch, "trunk");
await assert.rejects(codeberg.assertPublicRepository("https://codeberg.org/ali/gizli", options), { code: "PUBLIC_GIT_AUTH_REQUIRED" });
await assert.rejects(codeberg.assertPublicRepository("https://codeberg.org/ali/yok", options), { code: "PUBLIC_GIT_AUTH_REQUIRED" });
const root = await codeberg.readRepositoryRoot(null, "https://codeberg.org/ali/site", undefined, true, options);
assert.equal(root.sha, "a".repeat(40));
assert.deepEqual(root.entries.map((e) => `${e.name}:${e.type}`), ["package.json:file", "src:dir", "huge.bin:file"]);
assert.equal(await root.readFile("huge.bin"), null, "büyük dosya okunmaz");
assert.equal((await codeberg.readPackageManifest(null, "https://codeberg.org/ali/site", undefined, true, options)).name, "site");
await assert.rejects(codeberg.latestCommitSha("https://codeberg.org/ali/site", "yok", options), { code: "PUBLIC_GIT_BRANCH_NOT_FOUND" });
await assert.rejects(codeberg.assertPublicRepository("https://codeberg.org/ali/site", { fetchImpl: async () => { throw new Error("ağ"); } }), { code: "PUBLIC_GIT_UNREACHABLE" });
console.log("✓ codeberg herkese açık okuyucu: gizli/yok reddedilir, kök ve package.json okunur");

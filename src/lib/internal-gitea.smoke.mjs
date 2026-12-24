import assert from "node:assert/strict";
import "./internal-projects.smoke.mjs";

process.env.INTERNAL_GITEA_PUBLIC_ORIGIN = "http://192.168.10.7:81";
process.env.INTERNAL_GITEA_CLONE_ORIGIN = "http://ubuntu.example.ts.net:8092";
const { normalizeRepositoryUrl, repositoryCloneUrl, internalGiteaCloneUrl } = await import("./repository-url.js");

const publicUrl = "http://192.168.10.7:81/acme/control-panel.git";
assert.equal(normalizeRepositoryUrl(publicUrl), "http://192.168.10.7:81/acme/control-panel");
assert.equal(repositoryCloneUrl(normalizeRepositoryUrl(publicUrl)), "http://ubuntu.example.ts.net:8092/acme/control-panel.git");
assert.equal(normalizeRepositoryUrl("https://github.com/openai/openai-node.git"), "https://github.com/openai/openai-node");
assert.throws(
  () => normalizeRepositoryUrl("http://192.168.10.8:81/acme/control-panel.git"),
  (error) => error.code === "REPO_HOST_FORBIDDEN",
);

// Sahiplenilen kaynaklarda repo_url null/boştur; ayrıntı sayfası TypeError ile DEPLOY_FAILED vermemeli.
assert.equal(internalGiteaCloneUrl(null), null);
assert.equal(internalGiteaCloneUrl(""), null);
assert.equal(internalGiteaCloneUrl(undefined), null);

console.log("✓ Internal Gitea URL smoke tests passed");

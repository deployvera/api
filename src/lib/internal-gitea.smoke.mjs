import assert from "node:assert/strict";

process.env.INTERNAL_GITEA_PUBLIC_ORIGIN = "http://192.168.10.7:81";

const publicUrl = "http://192.168.10.7:81/acme/control-panel.git";
assert.equal(normalizeRepositoryUrl(publicUrl), "http://192.168.10.7:81/acme/control-panel");
assert.equal(normalizeRepositoryUrl("https://github.com/openai/openai-node.git"), "https://github.com/openai/openai-node");
assert.throws(
  () => normalizeRepositoryUrl("http://192.168.10.8:81/acme/control-panel.git"),
  (error) => error.code === "REPO_HOST_FORBIDDEN",
);

console.log("✓ Internal Gitea URL smoke tests passed");

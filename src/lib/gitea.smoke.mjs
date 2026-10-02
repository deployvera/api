import assert from "node:assert/strict";

process.env.INTERNAL_GITEA_PUBLIC_ORIGIN = "http://192.168.10.7:81";
process.env.INTERNAL_GITEA_CLONE_ORIGIN = "http://100.64.0.2:81";

const requested = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  requested.push(String(url));
};

try {
  const commit = await repositoryCommit(
    "http://192.168.10.7:81/acme/control-panel",
    "a".repeat(40),
  );
  assert.equal(commit.sha, "a".repeat(40));
  assert.equal(
    requested[0],
    `http://100.64.0.2:81/api/v1/repos/acme/control-panel/git/commits/${"a".repeat(40)}`,
  );
} finally {
  globalThis.fetch = originalFetch;
}


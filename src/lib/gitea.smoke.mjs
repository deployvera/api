import assert from "node:assert/strict";

process.env.INTERNAL_GITEA_PUBLIC_ORIGIN = "http://192.168.10.7:81";
process.env.INTERNAL_GITEA_CLONE_ORIGIN = "http://100.64.0.2:81";
const { repositoryCommit, listRepositoryCommits } = await import("./gitea.js");

const requested = [];
const originalFetch = globalThis.fetch;
const entry = {
  sha: "a".repeat(40),
  commit: { message: "test commit\nbody", author: { name: "Author", date: "2026-10-03T09:00:00Z" } },
  html_url: "http://192.168.10.7:81/acme/control-panel/commit/" + "a".repeat(40),
};
globalThis.fetch = async (url) => {
  requested.push(String(url));
  return new Response(JSON.stringify(String(url).includes("/git/commits/") ? entry : [entry]), {
    headers: { "content-type": "application/json" },
  });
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

  for (const suffix of ["", ".git", ".GIT", ".git/"]) {
    const repoUrl = `http://192.168.10.7:81/acme/control-panel${suffix}`;
    const commits = await listRepositoryCommits(repoUrl, "feature/commit-picker", 50);
    const url = new URL(requested.at(-1));
    assert.equal(url.pathname, "/api/v1/repos/acme/control-panel/commits");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      sha: "feature/commit-picker", limit: "50", stat: "false", verification: "false", files: "false",
    });
    assert.deepEqual(commits[0], {
      sha: entry.sha, shortSha: "aaaaaaa", message: "test commit",
      authorName: "Author", authoredAt: entry.commit.author.date, url: entry.html_url,
    });
    const selected = await repositoryCommit(repoUrl, "aaaaaaa");
    assert.equal(selected.sha, entry.sha);
    assert.equal(new URL(requested.at(-1)).pathname, "/api/v1/repos/acme/control-panel/git/commits/aaaaaaa");
  }

  await listRepositoryCommits("http://192.168.10.7:81/acme/control-panel.git", "main", 1000);
  assert.equal(new URL(requested.at(-1)).searchParams.get("limit"), "100");
  const previousRequests = requested.length;
  await assert.rejects(
    listRepositoryCommits("http://192.168.10.8:81/acme/control-panel.git", "main"),
    { code: "GITEA_REPO_FORBIDDEN" },
  );
  assert.equal(requested.length, previousRequests, "non-allowlisted origin must not be fetched");
} finally {
  globalThis.fetch = originalFetch;
}

console.log("✓ Gitea legacy URLs, lightweight commit listing, commit selection and origin guard passed");

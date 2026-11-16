import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const src = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
const fn = src.match(/(async function assertCommitOnConfiguredBranch[\s\S]*?\n}\n)/)[1];
class DeployError extends Error { constructor(code) { super(code); this.code = code; } }
class GitHubError extends Error {} class GitLabError extends Error {}
const run = (provider, results) => runInNewContext(`(${fn})`, {
  DeployError, rateLimitDetails: () => ({}), commitProvider: () => provider,
  github: { GitHubError, commitReachableFromBranch: async (...a) => results.github(...a) },
  gitlab: { GitLabError, commitReachableFromBranch: async (...a) => results.gitlab(...a) },
});
const dep = { repo_url: "https://github.com/o/r", branch: "main", source_project_id: 9 };
const sha = "a".repeat(40);
// GitHub: yalnız fork'ta bulunan SHA (compare behind/identical değil) reddedilir.
await assert.rejects(run("GITHUB", { github: async () => false })("u", dep, sha), { code: "COMMIT_NOT_ON_BRANCH" });
await run("GITHUB", { github: async (u, url, s, branch) => { assert.deepEqual([url, s, branch], [dep.repo_url, sha, "main"]); return true; } })("u", dep, sha);
await assert.rejects(run("GITLAB", { gitlab: async () => false })("u", dep, sha), { code: "COMMIT_NOT_ON_BRANCH" });
await run("GITLAB", { gitlab: async (u, id, s, b) => { assert.equal(id, 9); return b === "main"; } })("u", dep, sha);
// Gitea: eşdeğer sorgu yok (belgelendi), ek denetim yapılmaz.
await run("GITEA_OAUTH", {})("u", dep, sha);
// Sağlayıcı kaynağı: GitHub compare yalnız behind/identical kabul eder.
const gh = readFileSync(new URL("./github.js", import.meta.url), "utf8");
assert.match(gh, /\["behind", "identical"\]\.includes\(payload\?\.status\)/);
assert.match(gh, /compare\/\$\{encodeURIComponent\(sha\)\}\.\.\.\$\{encodeURIComponent\(String\(branch/);
assert.match(src, /await assertCommitOnConfiguredBranch\(userId, deployment, target\.sha\);/);
console.log("PASS: commit dağıtımı SHA'nın yapılandırılmış dalda olmasını ister (GitHub compare, GitLab refs)");

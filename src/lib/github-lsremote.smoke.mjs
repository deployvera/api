import assert from "node:assert/strict";
import {
  parseHeads, parseSymrefHead, validatedGithubRepo, publicRepositoryViaGit, publicBranchesViaGit, restOrGit, clearLsRemoteCache,
} from "./github-lsremote.js";
import { GitHubError } from "./github-api.js";

const sha = "a".repeat(40);
assert.deepEqual(parseHeads(`${sha}\trefs/heads/main\n${sha}\trefs/heads/feat/x\n${sha}\trefs/tags/v1\n`), ["main", "feat/x"]);
assert.deepEqual(parseHeads(""), []);
const many = Array.from({ length: 1001 }, (_, i) => `${sha}\trefs/heads/b${i}`).join("\n");
assert.throws(() => parseHeads(many), { code: "GITHUB_RESULT_LIMIT" });
assert.equal(parseHeads(Array.from({ length: 1000 }, (_, i) => `${sha}\trefs/heads/b${i}`).join("\n")).length, 1000);
assert.equal(parseSymrefHead(`ref: refs/heads/develop\tHEAD\n${sha}\tHEAD\n`), "develop");
assert.equal(parseSymrefHead(""), null);

assert.equal(validatedGithubRepo("https://github.com/o/r.git").url, "https://github.com/o/r");
for (const bad of ["http://github.com/o/r", "https://evil.com/o/r", "https://github.com/o", "https://github.com/o/r/x", "https://u:p@github.com/o/r", "https://github.com/-o/r", "file:///etc", "", "https://github.com/o/r;rm"]) {
  assert.throws(() => validatedGithubRepo(bad), { code: "GITHUB_REPO_FORBIDDEN" }, bad);
}

// sahte git: argümanlar, ortam, önbellek, eşzamanlılık
const calls = [];
let running = 0; let peak = 0;
const runner = (cmd, args, opts, cb) => {
  calls.push({ cmd, args, opts }); running += 1; peak = Math.max(peak, running);
  setTimeout(() => {
    running -= 1;
    if (args.some((a) => a.includes("/o/private"))) return cb(Object.assign(new Error("x"), { code: 128 }), "", "terminal prompts disabled secret");
    cb(null, args.includes("--symref") ? `ref: refs/heads/main\tHEAD\n${sha}\tHEAD\n` : `${sha}\trefs/heads/main\n${sha}\trefs/heads/dev\n`, "");
  }, 20);
};
const repo = await publicRepositoryViaGit("https://github.com/o/r", { runner });
assert.deepEqual([repo.full_name, repo.default_branch, repo.private], ["o/r", "main", false]);
assert.equal(calls[0].cmd, "git");
assert.ok(calls[0].args.includes("protocol.https.allow=always") && calls[0].args.includes("--"));
assert.equal(calls[0].opts.env.GIT_TERMINAL_PROMPT, "0");
assert.equal(calls[0].opts.env.GIT_ASKPASS, "/bin/false");
assert.equal(calls[0].opts.timeout, 10_000);
await publicRepositoryViaGit("https://github.com/o/r.git", { runner });
assert.equal(calls.length, 1, "60 sn önbellek");
assert.deepEqual(await publicBranchesViaGit("https://github.com/o/r", { runner }), ["main", "dev"]);

clearLsRemoteCache(); calls.length = 0;
await Promise.all(["a", "b", "c", "d", "e"].map((n) => publicBranchesViaGit(`https://github.com/o/${n}`, { runner })));
assert.equal(calls.length, 5); assert.ok(peak <= 2, `eşzamanlılık ${peak}`);

await assert.rejects(publicRepositoryViaGit("https://github.com/o/private", { runner }), (e) => e.code === "GITHUB_REPO_FORBIDDEN" && !/secret/.test(e.message));

// kota düşüşü: yalnız GITHUB_RATE_LIMITED git yoluna geçer
assert.equal(await restOrGit(async () => { throw new GitHubError("GITHUB_RATE_LIMITED"); }, async () => "git"), "git");
assert.equal(await restOrGit(async () => "rest", async () => "git"), "rest");
await assert.rejects(restOrGit(async () => { throw new GitHubError("GITHUB_REPO_FORBIDDEN"); }, async () => "git"), { code: "GITHUB_REPO_FORBIDDEN" });
console.log("github-lsremote smoke ok");

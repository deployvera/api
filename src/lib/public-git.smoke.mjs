import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { lsRemotePublic, parseLsRemote, parsePublicGitUrl, PublicGitError } from "./public-git.js";
import { readFileSync } from "node:fs";
import { normalizeRepositoryUrl } from "./repository-url.js";

// --- URL validation: internal hosts allowed, escapes and secrets refused ---
assert.equal(parsePublicGitUrl("http://192.168.10.7:81/ekip/proje.git"), "http://192.168.10.7:81/ekip/proje");
assert.equal(parsePublicGitUrl("https://git.example.org/a/b/c/"), "https://git.example.org/a/b/c");
for (const bad of ["", "ftp://x/a/b", "file:///etc/passwd", "ssh://git@x/a/b", "http://u:p@h/a/b", "http://h/a/b?x=1", "http://h/a", "http://h/a/../b", "not a url"]) {
  assert.throws(() => parsePublicGitUrl(bad), (e) => e instanceof PublicGitError && ["REPO_REQUIRED", "REPO_INVALID"].includes(e.code), bad);
}
for (const blocked of ["http://127.0.0.1:8000/a/b", "http://localhost/a/b", "http://169.254.169.254/a/b", "http://[::1]/a/b", "http://0.0.0.0/a/b"]) {
  assert.throws(() => parsePublicGitUrl(blocked), { code: "PUBLIC_GIT_HOST_FORBIDDEN" }, blocked);
}

// --- Internal gating: any host only with allowAnyHost; production behaviour unchanged ---
const internalOpts = { allowAnyHost: true };
assert.equal(normalizeRepositoryUrl("http://192.168.10.7:81/ekip/proje.git", internalOpts), "http://192.168.10.7:81/ekip/proje");
assert.equal(normalizeRepositoryUrl("https://git.example.org/a/b", internalOpts), "https://git.example.org/a/b");
assert.equal(normalizeRepositoryUrl("https://github.com/o/r.git", internalOpts), "https://github.com/o/r");
assert.throws(() => normalizeRepositoryUrl("http://127.0.0.1/a/b", internalOpts), { code: "REPO_HOST_FORBIDDEN" });
assert.throws(() => normalizeRepositoryUrl("http://192.168.10.7:81/ekip/proje"), { code: "REPO_HOST_FORBIDDEN" }, "production refuses other hosts");
assert.throws(() => normalizeRepositoryUrl("https://git.example.org/a/b"), { code: "REPO_HOST_FORBIDDEN" });
assert.throws(() => normalizeRepositoryUrl("http://github.com/o/r"), { code: "REPO_HOST_FORBIDDEN" }, "plain http GitHub stays refused");

// --- ls-remote output parsing ---
const sha = "a".repeat(40);
assert.deepEqual(parseLsRemote(`ref: refs/heads/dev\tHEAD\n${sha}\tHEAD\n${sha}\trefs/heads/dev\n${sha}\trefs/heads/main\n`), { branches: ["dev", "main"], defaultBranch: "dev" });

// --- real git against a stub smart-HTTP server ---
const pkt = (text) => (text.length + 4).toString(16).padStart(4, "0") + text;
function advert() {
  const caps = "multi_ack thin-pack side-band-64k ofs-delta symref=HEAD:refs/heads/main agent=git/stub";
  return Buffer.from(pkt("# service=git-upload-pack\n") + "0000" + pkt(`${sha} HEAD\0${caps}\n`) + pkt(`${sha} refs/heads/main\n`) + pkt(`${sha} refs/heads/dev\n`) + "0000");
}
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/public/repo.git/info/refs")) { res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" }); return res.end(advert()); }
  if (req.url.startsWith("/private/repo.git/info/refs")) { res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }); return res.end("auth"); }
  if (req.url.startsWith("/slow/repo.git/info/refs")) return; // never answers
  res.writeHead(404); res.end("nope");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
try {
  const ok = await lsRemotePublic(`${base}/public/repo.git`, { timeoutMs: 8000 });
  assert.deepEqual(ok, { branches: ["main", "dev"], defaultBranch: "main" });
  await lsRemotePublic(`${base}/public/repo.git`, { branch: "dev", timeoutMs: 8000 });
  await assert.rejects(lsRemotePublic(`${base}/public/repo.git`, { branch: "yok", timeoutMs: 8000 }), { code: "PUBLIC_GIT_BRANCH_NOT_FOUND" });
  await assert.rejects(lsRemotePublic(`${base}/private/repo.git`, { timeoutMs: 8000 }), { code: "PUBLIC_GIT_AUTH_REQUIRED" });
  await assert.rejects(lsRemotePublic(`${base}/missing/repo.git`, { timeoutMs: 8000 }), { code: "PUBLIC_GIT_UNREACHABLE" });
  const started = Date.now();
  await assert.rejects(lsRemotePublic(`${base}/slow/repo.git`, { timeoutMs: 700 }), { code: "PUBLIC_GIT_TIMEOUT" });
  assert.ok(Date.now() - started < 5000, "ls-remote is killed at the timeout");
  // Closed port: unreachable, not a hang.
  const closed = net.createServer(); await new Promise((r) => closed.listen(0, "127.0.0.1", r)); const port = closed.address().port; await new Promise((r) => closed.close(r));
  await assert.rejects(lsRemotePublic(`http://127.0.0.1:${port}/a/b.git`, { timeoutMs: 8000 }), { code: "PUBLIC_GIT_UNREACHABLE" });
  // Protocols other than http(s) are refused by git itself.
  await assert.rejects(lsRemotePublic("file:///tmp/none", { timeoutMs: 3000 }), (e) => e instanceof PublicGitError);
} finally { server.close(); server.closeAllConnections?.(); }

// --- Internal gating is wired server-side (never trusts the panel) ---
const deployments = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(deployments, /allowAnyHost: internalMode\(\)/);
assert.match(deployments, /customPublicGit = source === "public" && internalMode\(\)/);
assert.match(deployments, /lsRemotePublic\(repositoryCloneUrl\(repoUrl\)/);
const inspection = readFileSync(new URL("./repository-inspection.js", import.meta.url), "utf8");
assert.match(inspection, /source === "public" && process\.env\.INTERNAL_MODE === "true"/);

console.log("✓ public git URL validation, Internal host gating and ls-remote timeout smoke tests passed");

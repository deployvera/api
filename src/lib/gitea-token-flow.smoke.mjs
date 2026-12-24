import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
process.env.GITEA_URL = "http://gitea.test:81";
process.env.GITEA_CLIENT_ID = "test-client";
process.env.GITEA_CLIENT_SECRET = "test-secret";
process.env.GITEA_CALLBACK_URL = "http://api.test:4000/api/gitea/callback";
process.env.GITEA_CLONE_API_URL = "http://api.test:4000";
process.env.GITEA_DEPLOY_WEBHOOK_URL = "http://api.test:4000/api/webhooks/gitea/deploy";
process.env.GITEA_DEPLOY_WEBHOOK_SECRET = "a".repeat(64);
const token = "test-personal-token-never-sent-to-coolify";
globalThis.giteaTestRow = { access_token: token, gitea_username: "reader", refresh_token: null, access_token_expires_at: null };
let source = await readFile(new URL("./gitea-oauth.js", import.meta.url), "utf8");
source = source
  .replace('import dotenv from "dotenv";', 'const dotenv = { config() {} };')
  .replace('import redisClient from "../config/redis.js";', 'const redisClient = {};')
  .replace('import sql from "../config/db.js";', 'const sql = async () => [{allowed:true}];')
  .replace('import { encrypt, decrypt } from "../config/crypto.js";', 'const encrypt = x => x, decrypt = x => x;')
  .replace('import { withUser } from "./db-context.js";', `const withUser = (id, fn) => fn(async (strings, ...values) => {
    const query = strings.join(" ");
    if (query.includes("UPDATE gitea_connections")) {
      Object.assign(globalThis.giteaTestRow, { access_token: values[0], refresh_token: values[1], access_token_expires_at: values[2] });
    }
    return [globalThis.giteaTestRow];
  });`)
  .replace('import { generateDeployKey } from "./gitlab-crypto.js";', 'const generateDeployKey = () => {};')
  .replace('import { internalMode } from "./internal-mode.js";', 'const internalMode = () => false;')
  .replace('import { giteaFetch, retryIdempotent } from "./gitea-upstream.js";', `import { giteaFetch, retryIdempotent } from ${JSON.stringify(new URL("./gitea-upstream.js", import.meta.url).href)};`)
  .replace('import { cloneCache, invalidateGiteaCloneAccess } from "./gitea-clone-state.js";', `import { createCloneCache } from ${JSON.stringify(new URL("./gitea-clone-cache.js", import.meta.url).href)};
const cloneCache = createCloneCache(); const invalidateGiteaCloneAccess = (id) => cloneCache.invalidateUser(String(id));`)
  .replace('"./gitea-clone-auth.js"', JSON.stringify(new URL("./gitea-clone-auth.js", import.meta.url).href));
const gitea = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const repo = { id: 42, full_name: "org/project", html_url: "http://gitea.test:81/org/project", private: true, permissions: { pull: true, admin: false } };
const originalFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async (url, options) => {
  calls.push({ url: String(url), options });
  const u = new URL(url);
  if (u.pathname === "/login/oauth/access_token") {
    const body = new URLSearchParams(options.body);
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "old-refresh-token");
    return Response.json({ access_token: "fresh-access-token", refresh_token: "fresh-refresh-token", expires_in: 3600 });
  }
  if (u.pathname.includes(".git/")) return new Response("git-packet", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
  assert.equal(options.headers.Authorization, `token ${globalThis.giteaTestRow.access_token}`);
  if (u.pathname === "/api/v1/user/repos") return Response.json([repo]);
  if (u.pathname.includes("/hooks")) return Response.json({ message: "insufficient scope" }, { status: 403 });
  if (u.pathname.endsWith("/repos/search")) return Response.json({ data: [{ ...repo, private: false }, repo] });
  if (u.pathname.endsWith("/commits")) return Response.json([{ sha: "a".repeat(40), commit: { message: "hello" } }]);
  return Response.json(repo);
};
try {
  assert.equal((await gitea.assertRepositoryAccess("alice", repo.html_url)).permissions.admin, false);
  repo.private = false;
  await assert.rejects(gitea.addPushWebhook("alice", 42, "test"), { code: "GITEA_WEBHOOK_FORBIDDEN" });
  await assert.rejects(gitea.updatePushWebhook("alice", 42, 1), { code: "GITEA_WEBHOOK_FORBIDDEN" });
  repo.permissions.admin = true;
  await assert.rejects(gitea.addPushWebhook("alice", 42, "test"), { code: "GITEA_WEBHOOK_FORBIDDEN" });
  repo.permissions.admin = false;
  repo.private = true;
  await assert.rejects(gitea.assertRepositoryAccess("alice", "http://evil.test/org/project"));
  const publicRepos = await gitea.listRepositories("alice", { category: "public", search: "project" });
  assert.equal(publicRepos.length, 1);
  assert.equal(new URL(calls.at(-1).url).searchParams.get("q"), "project");
  assert.equal((await gitea.listRepositoryCommits("alice", 42, "dev"))[0].sha, "a".repeat(40));
  assert.equal(new URL(calls.at(-1).url).searchParams.get("stat"), "false");

  // --- readRepositoryRoot: git/trees + git/blobs (contents API kullanılmaz) ---
  {
    const sha = "c".repeat(40);
    const dockerfile = "FROM node:22\nCMD [\"node\",\"server.js\"]\n";
    const treeItems = [
      { path: "Dockerfile", mode: "100644", type: "blob", size: dockerfile.length, sha: "b1" },
      { path: "src", mode: "040000", type: "tree", sha: "t1" },
      { path: "vendor", mode: "160000", type: "commit", sha: "m1" },
      { path: "link", mode: "120000", type: "blob", size: 5, sha: "l1" },
      { path: "huge.js", mode: "100644", type: "blob", size: 5 * 1024 * 1024, sha: "h1" },
    ];
    const rootCalls = [];
    let treeStatuses = [];
    const prior = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const u = new URL(url);
      if (u.pathname.includes("/branches/") || u.pathname.includes("/tags/")) {
        rootCalls.push(u.pathname + u.search);
        if (u.pathname.endsWith("/branches/feature%2Fx")) return Response.json({ name: "feature/x", commit: { id: sha } });
        if (u.pathname.endsWith("/tags/v1.0")) return Response.json({ name: "v1.0", commit: { sha } });
        return Response.json({ message: "nf" }, { status: 404 });
      }
      if (u.pathname.includes("/git/trees/") || u.pathname.includes("/git/blobs/") || u.pathname.includes("/contents") || u.pathname.includes("/branches/") || u.pathname.includes("/tags/")) {
        rootCalls.push(u.pathname + u.search);
        if (u.pathname.includes("/git/trees/")) {
          if (u.pathname.endsWith(`/trees/${sha}`)) return treeStatuses.length ? new Response("{}", { status: treeStatuses.shift() }) : Response.json({ sha, tree: treeItems, truncated: false, total_count: treeItems.length, page: 1 });
          return Response.json({ message: "not found" }, { status: 404 });
        }
        if (u.pathname.endsWith("/git/blobs/b1")) return Response.json({ sha: "b1", size: dockerfile.length, encoding: "base64", content: Buffer.from(dockerfile).toString("base64") });
        return Response.json({ message: "not found" }, { status: 404 });
      }
      return prior(url, options);
    };
    try {
      const root = await gitea.readRepositoryRoot("alice", repo.html_url, sha);
      assert.deepEqual(root.entries.map((e) => [e.name, e.type]), [["Dockerfile", "file"], ["src", "dir"], ["vendor", "submodule"], ["link", "symlink"], ["huge.js", "file"]]);
      assert.equal(root.entries[0].size, dockerfile.length);
      assert.ok(rootCalls.every((c) => !c.includes("/contents")), "contents API çağrılmaz");
      const file = await root.readFile("Dockerfile");
      assert.deepEqual([file.type, file.name, file.encoding], ["file", "Dockerfile", "base64"]);
      assert.equal(Buffer.from(file.content, "base64").toString("utf8"), dockerfile);
      const { decodeContentPayload } = await import("./repository-detection.js");
      assert.equal(decodeContentPayload(file, 10_000), dockerfile, "decodeContentPayload ile uyumlu");
      assert.equal(await root.readFile("missing.js"), null, "olmayan dosya");
      assert.equal(await root.readFile("src"), null, "dizin dosya değildir");
      assert.equal(await root.readFile("link"), null, "symlink okunmaz");
      const before = rootCalls.length;
      const big = await root.readFile("huge.js");
      assert.equal(rootCalls.length, before, "büyük blob indirilmez");
      assert.equal(decodeContentPayload(big, 10_000), null);
      // Eğik çizgili dal adı önce /branches/ ile SHA'ya çözülür; etiket yedeği; SHA için ek çağrı yok.
      for (const ref of ["feature/x", "v1.0"]) assert.equal((await gitea.readRepositoryRoot("alice", repo.html_url, ref)).entries.length, 5, ref);
      assert.ok(rootCalls.some((c) => c.endsWith("/branches/feature%2Fx")));
      const beforeSha = rootCalls.length;
      await gitea.readRepositoryRoot("alice", repo.html_url, sha);
      assert.equal(rootCalls.slice(beforeSha).filter((c) => /\/(?:branches|tags)\//.test(c)).length, 0, "SHA için çözümleme çağrısı yok");
      // Eksik ref / boş depo: 404 -> boş liste.
      const empty = await gitea.readRepositoryRoot("alice", repo.html_url, "nope");
      assert.deepEqual(empty.entries, []);
      assert.equal(await empty.readFile("Dockerfile"), null);
      // Geçici 504 yeniden denenir.
      treeStatuses = [504];
      assert.equal((await gitea.readRepositoryRoot("alice", repo.html_url, sha)).entries.length, 5);
    } finally { globalThis.fetch = prior; }
  }
  // Expired OAuth connections rotate access + refresh tokens automatically,
  // so Coolify's stored proxy URL does not need to change.
  Object.assign(globalThis.giteaTestRow, {
    access_token: "expired-access-token",
    refresh_token: "old-refresh-token",
    access_token_expires_at: new Date(Date.now() - 60_000),
  });
  await gitea.listRepositories("alice");
  assert.equal(globalThis.giteaTestRow.access_token, "fresh-access-token");
  assert.equal(globalThis.giteaTestRow.refresh_token, "fresh-refresh-token");
  assert.ok(new Date(globalThis.giteaTestRow.access_token_expires_at).getTime() > Date.now());
  const clone = new URL(await gitea.repositoryCloneUrl("alice", 42));
  assert.equal(clone.origin, "http://api.test:4000");
  assert.equal(clone.href.includes(token), false);
  const header = `Basic ${Buffer.from(`${clone.username}:${clone.password}`).toString("base64")}`;
  const response = await gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" });
  assert.equal(await response.text(), "git-packet");
  assert.equal(calls.at(-1).options.headers.Authorization, `Basic ${Buffer.from(`reader:${globalThis.giteaTestRow.access_token}`).toString("base64")}`);
  await assert.rejects(gitea.cloneRepository("alice", 43, header, "info/refs", { method: "GET" }));

  // --- Dayanıklılık: önbellek, yeniden deneme, iptal ---
  const lookups = () => calls.filter((c) => c.url.includes("/api/v1/repositories/42")).length;
  const gitCalls = () => calls.filter((c) => c.url.includes(".git/")).length;
  const before = lookups();
  await (await gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" })).text();
  await (await gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" })).text();
  assert.equal(lookups(), before, "repositoryId -> full_name 60 sn önbellekte; Gitea'ya yeniden sorulmaz");

  // info/refs (GET) geçici 504'te yeniden denenir (en çok 2 kez); sonunda başarılı.
  const realFetch = globalThis.fetch;
  let failuresLeft = 2;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes(".git/") && failuresLeft-- > 0) { calls.push({ url: String(url), options }); return new Response("", { status: 504 }); }
    return realFetch(url, options);
  };
  const gitBefore = gitCalls();
  assert.equal(await (await gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" })).text(), "git-packet");
  assert.equal(gitCalls() - gitBefore, 3, "ilk deneme + 2 yeniden deneme");
  // Tükenince son 5xx yanıtı çağırana (503 eşlemesi için) döner; sonsuz döngü yok.
  failuresLeft = 99;
  const exhausted = await gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" });
  assert.equal(exhausted.status, 504);
  // git-upload-pack POST asla yeniden denenmez.
  failuresLeft = 99;
  const postBefore = gitCalls();
  const post = await gitea.cloneRepository("alice", 42, header, "git-upload-pack", { method: "POST", body: Buffer.from("0000") });
  assert.equal(post.status, 504);
  assert.equal(gitCalls() - postBefore, 1, "POST tek deneme");
  // Bağlantı hatası (fetch failed) GITEA_UNAVAILABLE'a çevrilir (route 503 + Retry-After verir).
  globalThis.fetch = async (url, options) => {
    if (String(url).includes(".git/")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    return realFetch(url, options);
  };
  await assert.rejects(gitea.cloneRepository("alice", 42, header, "git-upload-pack", { method: "POST", body: Buffer.from("0000") }), { code: "GITEA_UNAVAILABLE" });
  globalThis.fetch = realFetch;

  // İptal: bağlantı kesilince önbellek düşer; TTL dolmadan klon engellenir.
  const savedRow = globalThis.giteaTestRow;
  globalThis.giteaTestRow = null; // veritabanında bağlantı yok
  await (await gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" })).text(); // önbellek TTL içinde hâlâ geçerli
  await gitea.disconnect("alice");
  await assert.rejects(gitea.cloneRepository("alice", 42, header, "info/refs", { method: "GET" }), { code: "GITEA_NOT_CONNECTED" }, "iptal sonrası TTL içinde engellenir");
  globalThis.giteaTestRow = savedRow;
} finally { globalThis.fetch = originalFetch; delete globalThis.giteaTestRow; }
console.log("✓ Read-only PAT supports private commits/clone and public discovery without repository admin rights");

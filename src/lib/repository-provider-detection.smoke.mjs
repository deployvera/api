import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { detectDeployment, gatherDetectionInputs } from "./repository-detection.js";
import { decodeContentPayload } from "./repository-detection.js";
import { detectRepositoryDeployment } from "./repository-inspection.js";

process.env.ENCRYPTION_KEY = "ab".repeat(32); // yalnız test sabiti
process.env.GITEA_URL = "http://gitea.test:81";
process.env.GITLAB_URL = "https://gitlab.test";
globalThis.providerTestRow = { access_token: "tok", gitea_username: "reader", refresh_token: null, access_token_expires_at: null };

// Her sağlayıcı modülünü bağımlılıkları (Redis/DB/crypto) sahtelenmiş olarak yükler.
async function load(file, stubs) {
  let source = await readFile(new URL(`./${file}`, import.meta.url), "utf8");
  for (const [from, to] of stubs) {
    assert.ok(source.includes(from), `${file}: ${from}`);
    source = source.replace(from, to);
  }
  source = source.replace(/from "\.\/([\w-]+\.js)"/g, (_m, name) => `from ${JSON.stringify(new URL(`./${name}`, import.meta.url).href)}`);
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
const common = [
  ['import dotenv from "dotenv";', "const dotenv = { config() {} };"],
  ['import redisClient from "../config/redis.js";', "const redisClient = {};"],
  ['import { encrypt, decrypt } from "../config/crypto.js";', "const encrypt = x => x, decrypt = x => x;"],
];
const withUserStub = ['import { withUser } from "./db-context.js";', "const withUser = (id, fn) => fn(async () => [globalThis.providerTestRow]);"];
const github = await load("github.js", [...common, withUserStub]);
const gitlab = await load("gitlab.js", [...common, withUserStub, ['import sql from "../config/db.js";', "const sql = async () => [];"]]);
const gitea = await load("gitea-oauth.js", [...common, withUserStub, ['import sql from "../config/db.js";', "const sql = async () => [{allowed:true}];"], ['import { internalMode } from "./internal-mode.js";', "const internalMode = () => false;"]]);

const text = (root) => async (name, max) => decodeContentPayload(await root.readFile(name), max);
const b64 = (text) => Buffer.from(text).toString("base64");
const originalFetch = globalThis.fetch;
const calls = [];
let files;
let listing;
const gitHubStyle = (u) => {
  const rest = u.pathname.replace(/^.*\/contents\/?/, "");
  if (!rest) return listing === null ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(listing);
  const name = decodeURIComponent(rest);
  if (!(name in files)) return Response.json({ message: "Not Found" }, { status: 404 });
  return Response.json({ type: "file", name, encoding: "base64", content: b64(files[name]) });
};

try {
  // --- GitHub (genel depo) ---
  listing = [
    { name: "Dockerfile", type: "file", size: 40 }, { name: "composer.json", type: "file", size: 50 },
    { name: "package.json", type: "file", size: 90 }, { name: "src", type: "dir", size: 0 }, { name: "link", type: "symlink", size: 1 },
  ];
  files = { Dockerfile: "FROM php:8.3\nEXPOSE 8080\n", "composer.json": JSON.stringify({ require: { php: "^8.3" } }), "package.json": "{}" };
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    if (u.pathname === "/repos/acme/site") return Response.json({ private: false, full_name: "acme/site", default_branch: "main" });
    return gitHubStyle(u);
  };
  const root = await github.readRepositoryRoot("alice", "https://github.com/acme/site", "dev", true);
  assert.deepEqual(root.entries.map((e) => e.name), ["Dockerfile", "composer.json", "package.json", "src", "link"]);
  const inputs = await gatherDetectionInputs({ entries: root.entries, readText: text(root) });
  const result = detectDeployment({ entries: root.entries, manifest: {}, ...inputs });
  assert.equal(result.recommended, "dockerfile");
  assert.equal(result.portHint, 8080);
  assert.equal(result.versionHints.php, "8.3");
  assert.ok(calls.every((call) => !call.includes("/git/trees") && (call.startsWith("/repos/acme/site"))));
  assert.ok(calls.includes("/repos/acme/site/contents?ref=dev"), "kök listeleme yalnız kök dizini ister");
  assert.deepEqual(calls.filter((c) => c.includes("/contents/")).map((c) => c.split("?")[0].split("/contents/")[1]).sort(), ["Dockerfile", "composer.json"], "package.json ikinci kez okunmaz, symlink/dizin okunmaz");

  // .env.example + .env: en çok iki dosya okunur, değerler sonuçta yok; port env'den gelir (Dockerfile yok)
  const SECRET = "SENTINEL_PROVIDER_SECRET_77";
  listing = [
    { name: ".env", type: "file", size: 60 }, { name: ".env.example", type: "file", size: 30 }, { name: "package.json", type: "file", size: 20 }, { name: "tiny", type: "file", size: 1 },
  ];
  files = { ".env": `PORT=4100\nSECRET_TOKEN=${SECRET}`, ".env.example": "PORT=\nDATABASE_URL=\nSECRET_TOKEN=", "package.json": "{}" };
  calls.length = 0;
  const envProvider = {
    readRepositoryRoot: (...args) => github.readRepositoryRoot(...args),
  };
  const envResult = await detectRepositoryDeployment(envProvider, "alice", "https://github.com/acme/site", "main", true, { dependencies: { express: "5" } });
  assert.equal(envResult.portHint, 4100);
  assert.equal(envResult.portSource, "env");
  assert.equal(envResult.portFile, ".env");
  assert.equal(envResult.envFile, ".env.example");
  assert.deepEqual(envResult.envNames, ["PORT", "DATABASE_URL", "SECRET_TOKEN"]);
  assert.equal(JSON.stringify(envResult).includes(SECRET), false, ".env değerleri yanıta sızmaz");
  assert.deepEqual(calls.filter((c) => c.includes("/contents/")).map((c) => c.split("?")[0].split("/contents/")[1]).sort(), [".env", ".env.example"], "yalnız var olan env dosyaları okunur");
  // aşırı büyük .env listeleme boyutuna göre hiç okunmaz
  listing = [{ name: ".env", type: "file", size: 40_000 }, { name: "package.json", type: "file", size: 20 }];
  calls.length = 0;
  const bigEnv = await detectRepositoryDeployment(envProvider, "alice", "https://github.com/acme/site", "main", true, { dependencies: { next: "15" } });
  assert.deepEqual([bigEnv.portHint, bigEnv.portSource, bigEnv.envNames], [3000, "framework", []]);
  assert.ok(!calls.some((c) => c.includes("/contents/.env")));

  // dizin olarak dönen "dosya", boş depo (404) ve büyük dosya
  assert.equal(await text(root)("src", 1000), null);
  listing = null;
  assert.deepEqual((await github.readRepositoryRoot("alice", "https://github.com/acme/site", "main", true)).entries, []);
  listing = [{ name: "Dockerfile", type: "file" }];
  files = { Dockerfile: "x".repeat(200_000) };
  const big = await github.readRepositoryRoot("alice", "https://github.com/acme/site", "main", true);
  assert.equal(await text(big)("Dockerfile", 87_384), null, "kodlanmış boyut sınırını aşan dosya okunmaz");
  // özel depo yetkisiz: sağlayıcı yetki hatası aynen yükselir
  globalThis.fetch = async () => Response.json({ message: "nope" }, { status: 404 });
  await assert.rejects(github.readRepositoryRoot("alice", "https://github.com/acme/private", "main", true), { code: "GITHUB_REPO_FORBIDDEN" });

  // --- GitLab (genel depo) ---
  const treePages = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/v4/projects/acme%2Fsite") return Response.json({ id: 7, visibility: "public", default_branch: "main" });
    if (u.pathname === "/api/v4/projects/7/repository/tree") {
      const page = Number(u.searchParams.get("page"));
      treePages.push(page);
      const items = page === 1
        ? [{ name: "Dockerfile", type: "blob", mode: "100644" }, { name: "app", type: "tree" }, { name: "sub", type: "commit" }, { name: "lnk", type: "blob", mode: "120000" }]
        : page === 2 ? [{ name: "composer.json", type: "blob", mode: "100644" }, { name: ".env.example", type: "blob", mode: "100644" }] : [];
      return new Response(JSON.stringify(items), { headers: { "x-next-page": page < 3 ? String(page + 1) : "" } });
    }
    const match = /\/repository\/files\/(.+)$/.exec(u.pathname);
    if (match) {
      const name = decodeURIComponent(match[1]);
      if (name === "Dockerfile") return Response.json({ encoding: "base64", content: b64("FROM x\nEXPOSE 3000/tcp") });
      if (name === ".env.example") return Response.json({ encoding: "base64", content: b64("PORT=7000\nDB_PASSWORD=gitlab-sentinel") });
      return Response.json({ message: "404 File Not Found" }, { status: 404 });
    }
    return Response.json({}, { status: 404 });
  };
  const gl = await gitlab.readRepositoryRoot("alice", "https://gitlab.test/acme/site", "main", true);
  assert.deepEqual(gl.entries, [
    { name: "Dockerfile", type: "file" }, { name: "app", type: "dir" }, { name: "sub", type: "submodule" }, { name: "lnk", type: "symlink" }, { name: "composer.json", type: "file" }, { name: ".env.example", type: "file" },
  ]);
  assert.deepEqual(treePages, [1, 2, 3], "en çok 3 sayfa");
  assert.equal(await text(gl)("Dockerfile", 87_384), "FROM x\nEXPOSE 3000/tcp");
  assert.equal(await text(gl)("composer.json", 180_000), null);
  assert.equal(await text(gl)(".env.example", 43_692), "PORT=7000\nDB_PASSWORD=gitlab-sentinel");
  const glDetected = await detectRepositoryDeployment(gitlab, "alice", "https://gitlab.test/acme/site", "main", true, {});
  assert.deepEqual([glDetected.portHint, glDetected.portSource, glDetected.envFile, glDetected.envNames], [3000, "dockerfile", ".env.example", ["PORT", "DB_PASSWORD"]]);
  assert.equal(JSON.stringify(glDetected).includes("gitlab-sentinel"), false);

  // --- Gitea ---
  listing = [{ name: "Dockerfile", type: "file", size: 10 }, { name: "index.html", type: "file", size: 5 }];
  files = { Dockerfile: "FROM x\nEXPOSE 9000" };
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/v1/repos/org/project") return Response.json({ id: 42, full_name: "org/project", html_url: "http://gitea.test:81/org/project", private: true, default_branch: "main" });
    // Gitea kökü git/trees + git/blobs ile okunur (contents API yavaş).
    if (u.pathname === "/api/v1/repos/org/project/branches/main") return Response.json({ name: "main", commit: { id: "d".repeat(40) } });
    if (u.pathname === `/api/v1/repos/org/project/git/trees/${"d".repeat(40)}`) {
      return Response.json({ tree: listing.map((e) => ({ path: e.name, mode: "100644", type: "blob", size: e.size, sha: `sha-${e.name}` })), truncated: false, total_count: listing.length });
    }
    const blob = u.pathname.match(/\/git\/blobs\/sha-(.+)$/);
    if (blob && blob[1] in files) return Response.json({ encoding: "base64", content: Buffer.from(files[blob[1]]).toString("base64"), size: files[blob[1]].length });
    if (u.pathname.includes("/git/")) return Response.json({ message: "nf" }, { status: 404 });
    return gitHubStyle(u);
  };
  const gt = await gitea.readRepositoryRoot("alice", "http://gitea.test:81/org/project", "main");
  assert.deepEqual(gt.entries.map((e) => e.name), ["Dockerfile", "index.html"]);
  assert.equal(await text(gt)("Dockerfile", 87_384), "FROM x\nEXPOSE 9000");
  assert.equal(await text(gt)("composer.json", 180_000), null);
  await assert.rejects(gitea.readRepositoryRoot("alice", "http://evil.test/org/project", "main"));

  // --- Sağlayıcı hatası mevcut yanıtı bozmaz: detection null ---
  const failing = { readRepositoryRoot: async () => { throw new Error("provider down"); } };
  assert.equal(await detectRepositoryDeployment(failing, "u", "https://github.com/a/b", "main", true, {}), null);
  const failingRead = { readRepositoryRoot: async () => ({ entries: [{ name: "Dockerfile", type: "file" }], readFile: async () => { throw new Error("read failed"); } }) };
  assert.equal(await detectRepositoryDeployment(failingRead, "u", "https://github.com/a/b", "main", true, {}), null);
  const ok = { readRepositoryRoot: async (...args) => ({ entries: [{ name: "package.json", type: "file" }], readFile: async () => null, args }) };
  const detected = await detectRepositoryDeployment(ok, "u", "https://github.com/a/b", "main", true, { scripts: { build: "vite build" }, devDependencies: { vite: "5" } });
  assert.equal(detected.recommended, "static");
  assert.equal(detected.publishDirectoryHint, "/dist");
} finally { globalThis.fetch = originalFetch; delete globalThis.providerTestRow; }
console.log("✓ repository detection provider reads (GitHub/GitLab/Gitea bounded root listing and file reads)");

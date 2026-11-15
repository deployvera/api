import assert from "node:assert/strict";
import {
  GitHubError, classifyGitHubFailure, githubPathTemplate, createLogLimiter,
  githubRequest, assertPublicRepository, publicRepositoryCommits, configureGitHubRuntime,
} from "./github-api.js";

const headers = (map = {}) => new Headers(map);

// --- sınıflandırma ---
const kind = (input) => classifyGitHubFailure({ authenticated: true, notFoundCode: "GITHUB_UNAVAILABLE", message: "", headers: headers(), ...input });
assert.equal(kind({ status: 401 }), "GITHUB_RECONNECT_REQUIRED");
assert.equal(kind({ status: 401, authenticated: false }), "GITHUB_UNAVAILABLE");
assert.equal(kind({ status: 404, notFoundCode: "GITHUB_REPO_FORBIDDEN" }), "GITHUB_REPO_FORBIDDEN");
assert.equal(kind({ status: 403, headers: headers({ "x-ratelimit-remaining": "0" }) }), "GITHUB_RATE_LIMITED");
assert.equal(kind({ status: 403, headers: headers({ "retry-after": "30" }) }), "GITHUB_RATE_LIMITED");
assert.equal(kind({ status: 403, message: "You have exceeded a secondary rate limit" }), "GITHUB_RATE_LIMITED");
assert.equal(kind({ status: 403, message: "Abuse detection mechanism" }), "GITHUB_RATE_LIMITED");
assert.equal(kind({ status: 429 }), "GITHUB_RATE_LIMITED");
assert.equal(kind({ status: 403, message: "Resource not accessible" }), "GITHUB_UNAVAILABLE");
assert.equal(kind({ status: 502 }), "GITHUB_UNAVAILABLE");
assert.equal(kind({ status: 500, message: "rate limit" }), "GITHUB_UNAVAILABLE");

// --- yol şablonu: kimlik, depo adı, sorgu sızmaz ---
assert.equal(githubPathTemplate("/repos/acme/secret-app/commits?sha=main&per_page=50"), "/repos/:owner/:repo/commits");
assert.equal(githubPathTemplate("/repos/acme/secret-app"), "/repos/:owner/:repo");
assert.equal(githubPathTemplate("/repos/acme/secret-app/commits/abc123"), "/repos/:owner/:repo/commits/:ref");
assert.equal(githubPathTemplate("/repos/acme/secret-app/contents/package.json?ref=main"), "/repos/:owner/:repo/contents/:ref");
assert.equal(githubPathTemplate("/user/installations/12345/repositories?per_page=100&page=2"), "/user/installations/:id/repositories");
assert.equal(githubPathTemplate("/user"), "/user");

// --- günlük sınırlayıcı ---
let now = 0;
const limiter = createLogLimiter({ now: () => now, windowMs: 60_000 });
assert.equal(limiter("a"), true);
assert.equal(limiter("a"), false);
assert.equal(limiter("b"), true);
now = 60_001;
assert.equal(limiter("a"), true);

// --- githubRequest: sahte fetch, tek günlük satırı, sızıntı yok ---
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const lines = [];
console.warn = (line) => lines.push(String(line));
const respond = (status, body, h = {}) => async () => new Response(JSON.stringify(body), { status, headers: h });
const TOKEN = "ghu_SECRETTOKEN123";
const attempt = async (impl, path = "/repos/acme/secret-app/commits?sha=main", token = TOKEN, options) => {
  globalThis.fetch = impl;
  try { await githubRequest(path, token, options); return null; } catch (error) { return error; }
};

let error = await attempt(respond(401, { message: "Bad credentials" }));
assert.ok(error instanceof GitHubError);
assert.equal(error.code, "GITHUB_RECONNECT_REQUIRED");
assert.equal(error.status, 401);
assert.equal(lines.length, 1);
assert.match(lines[0], /^\[github\] /);
assert.match(lines[0], /status=401/);
assert.match(lines[0], /path=\/repos\/:owner\/:repo\/commits/);
assert.match(lines[0], /code=GITHUB_RECONNECT_REQUIRED/);
assert.match(lines[0], /Bad credentials/);
for (const secret of [TOKEN, "acme", "secret-app", "main", "Bearer"]) assert.ok(!lines[0].includes(secret), `günlükte ${secret} olmamalı`);

// Aynı satır 60 sn içinde tekrar yazılmaz.
error = await attempt(respond(401, { message: "Bad credentials" }));
assert.equal(error.code, "GITHUB_RECONNECT_REQUIRED");
assert.equal(lines.length, 1);

error = await attempt(respond(403, { message: "API rate limit exceeded for user ID 987654" }, { "x-ratelimit-remaining": "0" }));
assert.equal(error.code, "GITHUB_RATE_LIMITED");
assert.equal(error.status, 403);
assert.equal(lines.length, 2);
assert.ok(!lines[1].includes("987654"));
configureGitHubRuntime(); // soğuma bu testin sonraki çağrılarını engellemesin

error = await attempt(respond(404, { message: "Not Found" }), "/repos/acme/x", TOKEN, { notFoundCode: "GITHUB_FILE_NOT_FOUND" });
assert.equal(error.code, "GITHUB_FILE_NOT_FOUND");
assert.equal(lines.length, 3, "404 de teşhis için tek satır yazar");

error = await attempt(respond(502, { message: "Bad gateway" }), "/user");
assert.equal(error.code, "GITHUB_UNAVAILABLE");
assert.equal(error.status, 502);

error = await attempt(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }, "/user/installations?per_page=100");
assert.equal(error.code, "GITHUB_UNAVAILABLE");
assert.equal(error.status, null);
assert.match(lines.at(-1), /status=network/);
assert.match(lines.at(-1), /ENOTFOUND/);

// Başarılı yanıt günlük yazmaz.
const before = lines.length;
globalThis.fetch = respond(200, { ok: true });
assert.deepEqual(await githubRequest("/user", TOKEN), { ok: true });
assert.equal(lines.length, before);

// --- herkese açık depo commit listesi ---
const calls = [];
const publicRepo = { private: false, full_name: "acme/open", default_branch: "trunk" };
const commit = (sha) => ({ sha, html_url: `https://github.com/acme/open/commit/${sha}`, commit: { message: "m\nbody", author: { name: "A", date: "2026-01-01T00:00:00Z" } } });
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), auth: init.headers.Authorization ?? null });
  if (String(url).endsWith("/repos/acme/open")) return new Response(JSON.stringify(publicRepo), { status: 200 });
  return new Response(JSON.stringify([commit("a".repeat(40)), commit("b".repeat(40))]), { status: 200 });
};
let commits = await publicRepositoryCommits("https://github.com/acme/open", "main", 50, null);
assert.equal(commits.length, 2);
assert.deepEqual(Object.keys(commits[0]).sort(), ["authorName", "authoredAt", "message", "sha", "shortSha", "url"]);
assert.equal(commits[0].shortSha, "aaaaaaa");
assert.equal(commits[0].message, "m");
assert.ok(calls.every((call) => call.auth === null), "bağlantı yoksa anonim");
assert.match(calls[1].url, /\/repos\/acme\/open\/commits\?sha=main&per_page=50$/);

calls.length = 0;
configureGitHubRuntime(); // herkese açık önbellek bu testte yeniden çağrıyı gizlemesin
commits = await publicRepositoryCommits("https://github.com/acme/open.git", "", 50, "tok");
assert.ok(calls.every((call) => call.auth === "Bearer tok"), "bağlantı varsa kullanıcı belirteci kullanılır");
assert.match(calls[1].url, /sha=trunk/);

// Belirteç iptal edilmişse anonim yola düşer.
calls.length = 0;
configureGitHubRuntime();
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), auth: init.headers.Authorization ?? null });
  if (init.headers.Authorization) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
  if (String(url).endsWith("/repos/acme/open")) return new Response(JSON.stringify(publicRepo), { status: 200 });
  return new Response(JSON.stringify([commit("c".repeat(40))]), { status: 200 });
};
commits = await publicRepositoryCommits("https://github.com/acme/open", "main", 50, "revoked");
assert.equal(commits[0].sha, "c".repeat(40));
assert.equal(calls.at(-1).auth, null);

// Özel depo ve başka host reddedilir.
globalThis.fetch = respond(200, { private: true, full_name: "acme/closed" });
await assert.rejects(publicRepositoryCommits("https://github.com/acme/closed", "main", 50, "tok"), { code: "GITHUB_REPO_FORBIDDEN" });
await assert.rejects(assertPublicRepository("https://gitlab.com/acme/open"), { code: "GITHUB_REPO_FORBIDDEN" });

// 429 anonim yolda hız sınırı olarak kalır, gizlenmez.
configureGitHubRuntime();
globalThis.fetch = respond(429, { message: "rate limit" });
await assert.rejects(publicRepositoryCommits("https://github.com/acme/open", "main", 50, null), { code: "GITHUB_RATE_LIMITED" });

globalThis.fetch = realFetch;
console.warn = realWarn;
console.log("✓ GitHub hata sınıfları, güvenli tek satır günlük ve herkese açık depo commit listesi doğrulandı");

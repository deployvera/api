import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
import { createClient } from "redis";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test services required");
const base = process.env.TEST_ADMINER_URL;
if (!base || new URL(base).hostname !== "127.0.0.1") throw new Error("Loopback Adminer test container required");
// Keep the browser's public Origin even though the integration test reaches
// Apache through loopback, matching the production reverse-proxy request.
const origin = process.env.TEST_ADMINER_ORIGIN || process.env.ADMINER_PUBLIC_ORIGIN || "https://db.deployvera.com";
if (new URL(origin).protocol !== "https:") throw new Error("Secure Adminer Origin required");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const redis = createClient({ url: `redis://127.0.0.1:${process.env.REDIS_PORT}` });
await redis.connect();
const cookies = new Map();
async function request(path, fields, source = origin) {
  const result = await fetch(`${base}${path}`, { redirect: "manual", method: fields ? "POST" : "GET",
    headers: { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      ...(fields ? { Origin: source, "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    ...(fields ? { body: new URLSearchParams(fields) } : {}) });
  for (const value of result.headers.getSetCookie()) { const [k, v] = value.split(";")[0].split("="); cookies.set(k, v); }
  return result;
}
const probe = `csrf_probe_${crypto.randomBytes(6).toString("hex")}`;
const ticket = crypto.randomBytes(32).toString("base64url");
async function count() { return Number((await owner`SELECT count(*) AS count FROM ${owner(probe)}`)[0].count); }
try {
  await owner`CREATE TABLE ${owner(probe)} (value integer)`;
  await redis.set(`dbadmin:ticket:${ticket}`, JSON.stringify({ engine: "pgsql",
    host: process.env.TEST_ADMINER_DB_HOST || "host.docker.internal", port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME, username: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD }), { EX: 45 });
  const launch = await request(`/launch.php?ticket=${ticket}`);
  assert.equal(launch.status, 200);
  const html = await launch.text();
  const nonce = html.match(/name="login_nonce" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(nonce, "Launch must issue an unpredictable login nonce");
  assert.equal((await request(`/launch.php?ticket=${ticket}`)).status, 400, "Ticket is one-use");
  const auth = { "auth[driver]": "pgsql", "auth[server]": "ignored", "auth[username]": "ignored", "auth[password]": "", "auth[db]": "ignored", login_nonce: nonce };
  const query = `INSERT INTO ${probe} VALUES (1)`;
  assert.equal((await request("/adminer.php", { ...auth, token: "x", query })).status, 403, "Mixed login/mutation cannot bootstrap");
  const login = await request("/adminer.php", auth);
  assert.equal(login.status, 302, "Legitimate launch must log in and redirect to pinned target");
  assert.equal((await request("/adminer.php", auth)).status, 403, "Launch nonce cannot be replayed");
  const location = login.headers.get("location");
  assert.ok(location);
  const sqlPath = new URL(location, base);
  sqlPath.searchParams.set("sql", "");
  let path = sqlPath.pathname + sqlPath.search;
  let page = await request(path);
  for (let redirects = 0; page.status === 302 && redirects < 3; redirects++) {
    const next = new URL(page.headers.get("location"), base);
    assert.equal(next.origin, new URL(base).origin);
    next.searchParams.set("sql", "");
    path = next.pathname + next.search;
    page = await request(path);
  }
  assert.equal(page.status, 200);
  const body = await page.text();
  const token = body.match(/name=['"]token['"][^>]*value=['"]([^'"]+)['"]/)?.[1];
  assert.ok(token, "Ordinary SQL form must retain its session CSRF token");
  const invalid = await request(path, { token: "attacker-token", query });
  assert.equal(invalid.status, 200);
  await invalid.text();
  assert.equal(await count(), 0, "Original arbitrary-token SQL attack must not execute");
  assert.equal((await request(path, { token, query }, "https://malicious.apps.deployvera.com")).status, 403);
  assert.equal((await request(path, { token, query }, "")).status, 403);
  assert.equal((await request(path, { token, query, "auth[driver]": "pgsql" })).status, 403);
  assert.equal(await count(), 0);
  const valid = await request(path, { token, query });
  assert.equal(valid.status, 200);
  const resultHtml = await valid.text();
  assert.equal(await count(), 1, `Legitimate valid-token SQL remains usable: ${resultHtml.match(/<p class=['"]error['"][\s\S]*?<\/p>/)?.[0] || path}`);
  const logout = await request(path, { token, logout: "1" });
  assert.equal(logout.status, 302, "Logout remains usable");
  console.log("✓ Adminer HTTP/SQL: launch, one-use ticket/nonce, mixed auth, arbitrary CSRF, sibling/missing Origin, legitimate SQL and logout");
} finally {
  await owner`DROP TABLE IF EXISTS ${owner(probe)}`;
  await redis.del(`dbadmin:ticket:${ticket}`);
  await Promise.all([owner.end(), redis.quit()]);
}

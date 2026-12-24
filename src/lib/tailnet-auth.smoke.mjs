// Tailnet girişi: genel dinleyicide sahte Tailscale/sır başlıkları yok sayılır, tailnet jetonu genelde geçmez.
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

process.env.SESSION_SECRET = "tailnet-auth-smoke-secret-long-enough-0123";

const {
  parseTailnetConfig, tailnetGate, tailnetRequestListener, TAILNET_SECRET_HEADER, TAILSCALE_LOGIN_HEADER,
  TAILNET_SESSION_TTL_SECONDS, adminTailnetOnly, adminPanelOrigin,
} = await import("./tailnet-auth.js");
const { issueToken, requireAuth } = await import("./session.js");

const FOUNDER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SECRET = "s".repeat(48);
const ENV = {
  TAILNET_LOGIN_ENABLED: "true",
  TAILNET_PORT: "8090",
  TAILNET_PROXY_SECRET: SECRET,
  TAILNET_ORIGIN: "https://ops.example.ts.net",
  TAILSCALE_ADMIN_LOGINS: `founder@github=${FOUNDER}, other@github=${OTHER}`,
};

// --- ayar ayrıştırma: tek anahtar, bozuk ayarda kapalı ---
assert.equal(parseTailnetConfig({}).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILNET_LOGIN_ENABLED: "false" }).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILNET_PROXY_SECRET: "short" }).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILNET_PORT: "8000" }).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILNET_ORIGIN: "https://deployvera.com" }).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILNET_ORIGIN: "http://ops.example.ts.net" }).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILSCALE_ADMIN_LOGINS: "founder@github" }).enabled, false);
assert.equal(parseTailnetConfig({ ...ENV, TAILSCALE_ADMIN_LOGINS: `founder@github=${FOUNDER},bad=x` }).enabled, false);
const config = parseTailnetConfig(ENV);
assert.equal(config.enabled, true);
assert.equal(config.logins.get("founder@github"), FOUNDER);

// Tailnet girişi olmayan kurulumda (Internal, yerel) kapı devre dışıdır; bağlantılar genel panele gider.
let passed = false;
adminTailnetOnly(parseTailnetConfig({}))({ tailnet: null }, null, () => { passed = true; });
assert.equal(passed, true);
assert.equal(adminPanelOrigin("https://p.test", {}), "https://p.test");
assert.equal(adminPanelOrigin("https://p.test", ENV), "https://ops.example.ts.net");

// --- uçtan uca: aynı uygulama iki dinleyicide ---
const app = express();
app.use(tailnetGate(config));
app.get("/whoami", (req, res) => res.json({
  tailnet: req.tailnet,
  leaked: Boolean(req.headers[TAILSCALE_LOGIN_HEADER] || req.headers[TAILNET_SECRET_HEADER]),
}));
app.use("/admin", adminTailnetOnly(config));
app.get("/admin/x", (_req, res) => res.json({ admin: true }));
app.get("/me", requireAuth, (req, res) => res.json({ id: req.user.id, authMethod: req.authMethod }));

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
const publicServer = await listen(http.createServer(app));
const tailnetServer = await listen(http.createServer(tailnetRequestListener(app)));
const url = (server, path) => `http://127.0.0.1:${server.address().port}${path}`;
const get = async (server, path, headers = {}) => {
  const response = await fetch(url(server, path), { headers });
  return { status: response.status, body: await response.json() };
};

const founderToken = (claims) => issueToken({ id: FOUNDER, email: "f@example.com", role: "admin" }, claims).token;
const tailnetToken = founderToken({ amr: "tailscale", sid: "s1", tsStart: Date.now() });
const spoof = { [TAILSCALE_LOGIN_HEADER]: "founder@github", [TAILNET_SECRET_HEADER]: SECRET };

try {
  // Genel dinleyici: sır doğru olsa bile kimlik başlığı yok sayılır ve uygulamaya ulaşmaz.
  let r = await get(publicServer, "/whoami", spoof);
  assert.equal(r.status, 200);
  assert.equal(r.body.tailnet, null);
  assert.equal(r.body.leaked, false);

  // Genel dinleyici: tailnet jetonu reddedilir (çalınsa da genel adreste geçmez).
  r = await get(publicServer, "/me", { authorization: `Bearer ${tailnetToken}`, ...spoof });
  assert.equal(r.status, 401);
  assert.equal(r.body.reason, "TAILNET_ONLY");

  // Genel dinleyici: olağan parola oturumu etkilenmez.
  r = await get(publicServer, "/me", { authorization: `Bearer ${founderToken()}` });
  assert.deepEqual(r.body, { id: FOUNDER, authMethod: "password" });

  // Tailnet dinleyicisi: sır yok ya da yanlışsa hiçbir şey dönmez (vekil dışı istek).
  assert.equal((await get(tailnetServer, "/whoami", { [TAILSCALE_LOGIN_HEADER]: "founder@github" })).status, 404);
  assert.equal((await get(tailnetServer, "/whoami", { ...spoof, [TAILNET_SECRET_HEADER]: "x".repeat(48) })).status, 404);

  // Tailnet dinleyicisi: eşlenmeyen kimlik normal ziyaretçidir.
  r = await get(tailnetServer, "/whoami", { ...spoof, [TAILSCALE_LOGIN_HEADER]: "pi@github" });
  assert.equal(r.body.tailnet, null);

  // Tailnet dinleyicisi: eşlenen kimlik (büyük/küçük harf duyarsız).
  r = await get(tailnetServer, "/whoami", { ...spoof, [TAILSCALE_LOGIN_HEADER]: "Founder@GitHub" });
  assert.deepEqual(r.body.tailnet, { login: "founder@github", userId: FOUNDER });
  assert.equal(r.body.leaked, false);

  r = await get(tailnetServer, "/me", { authorization: `Bearer ${tailnetToken}`, ...spoof });
  assert.deepEqual(r.body, { id: FOUNDER, authMethod: "tailscale" });

  // Kimlik başka kullanıcıya eşlenirse ya da eşleme kalkarsa jeton geçmez.
  r = await get(tailnetServer, "/me", { authorization: `Bearer ${tailnetToken}`, ...spoof, [TAILSCALE_LOGIN_HEADER]: "other@github" });
  assert.equal(r.body.reason, "TAILNET_IDENTITY_CHANGED");
  r = await get(tailnetServer, "/me", { authorization: `Bearer ${tailnetToken}`, ...spoof, [TAILSCALE_LOGIN_HEADER]: "pi@github" });
  assert.equal(r.body.reason, "TAILNET_IDENTITY_CHANGED");

  // Yönetim uçları: genel adreste geçerli yönetici jetonu, kilit, cihaz jetonu ya da sahte başlıkla da 404; VPN'de açık.
  for (const headers of [{}, spoof, { authorization: `Bearer ${founderToken()}`, "x-admin-unlock": "x" }, { authorization: "Mobile x" }]) {
    assert.equal((await get(publicServer, "/admin/x", headers)).status, 404);
  }
  assert.equal((await get(tailnetServer, "/admin/x", { ...spoof, [TAILSCALE_LOGIN_HEADER]: "pi@github" })).status, 404);
  assert.deepEqual((await get(tailnetServer, "/admin/x", spoof)).body, { admin: true });

  // 12 saati aşan oturum geçmez.
  const stale = founderToken({ amr: "tailscale", sid: "s0", tsStart: Date.now() - TAILNET_SESSION_TTL_SECONDS * 1000 - 1 });
  r = await get(tailnetServer, "/me", { authorization: `Bearer ${stale}`, ...spoof });
  assert.equal(r.body.reason, "TAILNET_SESSION_EXPIRED");
} finally {
  publicServer.close();
  tailnetServer.close();
}

console.log("tailnet-auth smoke: ok");

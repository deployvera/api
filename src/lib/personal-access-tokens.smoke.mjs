import assert from "node:assert/strict";

process.env.SESSION_SECRET = "pat-smoke-secret-that-is-long-enough-123";
const pat = await import("./personal-access-tokens.js");
const { requireAuth, setPatStore, setAgentAccountBlockLookup } = await import("./session.js");

// --- Saf parçalar ---
const token = pat.generatePatToken();
assert.match(token, /^dvp_[A-Za-z0-9_-]{43}$/);
assert.equal(pat.parsePatToken(token), token);
assert.equal(pat.parsePatToken(`${token}x`), null);
assert.equal(pat.parsePatToken("dvp_short"), null);
assert.equal(pat.parsePatToken(`dvp_${"!".repeat(43)}`), null);
assert.equal(pat.parsePatToken(null), null);
assert.equal(pat.isPatCandidate("dvp_x"), true);
assert.equal(pat.isPatCandidate("a.b"), false);
assert.notEqual(pat.generatePatToken(), token);
assert.equal(pat.hashPatToken(token).length, 64);
assert.notEqual(pat.hashPatToken(token), token);
assert.equal(pat.patDisplayPrefix(token), token.slice(0, 12));
assert.equal(pat.agentTokensEnabled({}), false);
assert.equal(pat.agentTokensEnabled({ AGENT_TOKENS_ENABLED: "true" }), true);
assert.equal(pat.agentTokensEnabled({ AGENT_TOKENS_ENABLED: "1" }), false);

// İzin listesi: sözleşmedeki rotalar, doğru kapsamla.
const expected = {
  read: [
    ["GET", "/services"], ["GET", "/services/:id"], ["GET", "/deployments"], ["GET", "/deployments/status"],
    ["GET", "/deployments/capabilities"], ["GET", "/deployments/:id"], ["GET", "/deployments/:id/builds"],
    ["GET", "/deployments/:id/builds/:buildId"], ["GET", "/deployments/:id/logs"],
    ["GET", "/deployments/:id/runtime-diagnosis"], ["GET", "/deployments/:id/commit-status"],
    ["GET", "/deployments/:id/repository-commits"], ["GET", "/deployments/:id/rollback-options"],
    ["GET", "/services/:id/managed-databases"], ["GET", "/managed-databases/:id/logs"],
    ["GET", "/github/repositories"], ["GET", "/gitlab/repositories"], ["GET", "/gitea/repositories"],
    ["POST", "/domains/connections/:deploymentId/check"],
  ],
  deploy: [
    ["POST", "/deployments/:id/deploy"], ["POST", "/deployments/:id/repository-commits/:sha/deploy"],
    ["POST", "/deployments/:id/builds/:buildId/cancel"], ["POST", "/deployments/:id/builds/:buildId/rollback"],
    ["POST", "/services/:id/deployments"], ["POST", "/deployments/:id/domain/verification"],
    ["PATCH", "/deployments/:id/domain"], ["DELETE", "/deployments/:id/domain"],
  ],
  env: [
    ["GET", "/deployments/:id/envs"], ["POST", "/deployments/:id/envs"], ["POST", "/deployments/:id/envs/bulk"],
    ["POST", "/deployments/:id/envs/apply"], ["DELETE", "/deployments/:id/envs/:envUuid"],
  ],
};
for (const [scope, routes] of Object.entries(expected)) {
  for (const [method, route] of routes) {
    assert.equal(pat.requiredScopeFor(method, route), scope, `${method} ${route}`);
    assert.deepEqual(pat.checkPatAccess({ method, baseUrl: "/api", routePath: route, scopes: [scope] }), { ok: true, scope });
    // Aynı rota yanlış kapsamla
    const other = scope === "read" ? ["deploy", "env"] : ["read"];
    assert.equal(pat.checkPatAccess({ method, baseUrl: "/api", routePath: route, scopes: other }).code, "PAT_SCOPE_MISSING");
  }
}
// İzin listesinde OLMAYAN uçlar (proje oluşturma, hesap, yönetim, yönetim anahtarları, yıkıcı uçlar).
for (const [method, route] of [
  ["POST", "/services"], ["POST", "/services/trial"], ["POST", "/services/free"], ["POST", "/services/internal-project"], ["PATCH", "/me"],
  ["GET", "/me"], ["GET", "/me/access-tokens"], ["POST", "/me/access-tokens"], ["DELETE", "/me/access-tokens/:id"],
  ["GET", "/admin/users"], ["POST", "/admin/users/:id/status"], ["GET", "/admin/mcp-approvals/:id"], ["POST", "/admin/mcp-approvals/:id/approve"], ["POST", "/admin/mcp-approvals/:id/deny"], ["GET", "/mobile/admin/dashboard"],
  ["DELETE", "/deployments/:id"], ["DELETE", "/services/:id"], ["PATCH", "/services/:id"], ["POST", "/account-domains"], ["POST", "/deployments/:id/domain"],
  ["POST", "/domains/connections/:deploymentId"], ["POST", "/dns/auto-setup"], ["POST", "/account-domains/:id/assign"],
  ["GET", "/deployments/:id/builds/:buildId/resource-usage"], ["PUT", "/deployments/:id/envs"],
  ["GET", "/deployments/:id/preview-auth"], ["POST", "/deployments/:id/workspace"],
  ["GET", "/managed-databases"], ["POST", "/services/:id/managed-databases"], ["DELETE", "/managed-databases/:id"],
  ["GET", "/managed-databases/:id/connection"], ["POST", "/managed-databases/:id/session"],
  ["POST", "/managed-databases/:id/mongo-session"], ["POST", "/managed-databases/:id/redis-session"],
  ["GET", "/managed-databases/:id/compass"], ["POST", "/managed-databases/:id/compass"],
  ["GET", "/managed-databases/:id/explorer"], ["POST", "/managed-databases/:id/explorer"],
  ["GET", "/services/:id/database-connections"], ["POST", "/database-connections/:id/session"],
]) {
  const result = pat.checkPatAccess({ method, baseUrl: "/api", routePath: route, scopes: ["read", "deploy", "env"] });
  assert.equal(result.ok, false, `${method} ${route}`);
  assert.equal(result.code, "PAT_ROUTE_NOT_ALLOWED", `${method} ${route}`);
}
assert.equal(pat.checkPatAccess({ method: "GET", baseUrl: "/api", routePath: undefined, scopes: ["read"] }).code, "PAT_ROUTE_NOT_ALLOWED");
assert.equal(pat.checkPatAccess({ method: "GET", baseUrl: "/api", routePath: /regex/, scopes: ["read"] }).code, "PAT_ROUTE_NOT_ALLOWED");
assert.equal(pat.normalizeRoutePattern("/api", "/services/"), "/services");

// Oluşturma doğrulaması
assert.deepEqual(pat.validateCreateInput({ name: " CI ", scopes: ["env", "read"], expiresInDays: 30 }),
  { ok: true, name: "CI", scopes: ["read", "env"], expiresInDays: 30, requireDeployApproval: false });
assert.equal(pat.validateCreateInput({ name: "x", scopes: ["read"] }).expiresInDays, 90);
assert.equal(pat.validateCreateInput({ name: "", scopes: ["read"] }).code, "INVALID_NAME");
assert.equal(pat.validateCreateInput({ name: "x".repeat(61), scopes: ["read"] }).code, "INVALID_NAME");
assert.equal(pat.validateCreateInput({ name: 5, scopes: ["read"] }).code, "INVALID_NAME");
assert.equal(pat.validateCreateInput({ name: "x", scopes: ["deploy"] }).code, "INVALID_SCOPES");
assert.equal(pat.validateCreateInput({ name: "x", scopes: ["read", "admin"] }).code, "INVALID_SCOPES");
assert.equal(pat.validateCreateInput({ name: "x", scopes: [] }).code, "INVALID_SCOPES");
assert.equal(pat.validateCreateInput({ name: "x", scopes: "read" }).code, "INVALID_SCOPES");
assert.equal(pat.validateCreateInput({ name: "x", scopes: ["read"], expiresInDays: 7 }).code, "INVALID_EXPIRY");
assert.equal(pat.validateCreateInput(null).code, "INVALID_NAME");

// --- requireAuth, sahte depoyla ---
function response() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  res.set = () => res;
  res.once = () => res;
  return res;
}
async function call({ bearer = token, method = "GET", route = "/services", store, flag = "true" } = {}) {
  process.env.AGENT_TOKENS_ENABLED = flag;
  setPatStore(store);
  const req = { headers: { authorization: `Bearer ${bearer}` }, method, baseUrl: "/api", route: { path: route } };
  const res = response();
  let nextCalled = false;
  await requireAuth(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}
const good = { id: "pat-1", userId: "user-1", email: "u@example.test", scopes: ["read"] };
let touched = 0;
const store = { lookup: async () => good, touch: async () => { touched += 1; } };

// bayrak kapalı -> PAT_DISABLED, depoya hiç gidilmez
{
  let looked = false;
  const r = await call({ flag: "false", store: { lookup: async () => { looked = true; return good; } } });
  assert.equal(r.res.statusCode, 401); assert.equal(r.res.body.code, "PAT_DISABLED");
  assert.equal(r.nextCalled, false); assert.equal(looked, false);
}
// geçerli
{
  const r = await call({ store });
  assert.equal(r.nextCalled, true);
  assert.deepEqual(r.req.user, { id: "user-1", email: "u@example.test", role: "user" });
  assert.deepEqual(r.req.pat, { id: "pat-1", scopes: ["read"], kind: "pat", requireDeployApproval: false, label: "" });
  assert.equal(touched, 1);
}
// yönetici hesabın PAT'i bile admin rolü taşımaz
{
  const r = await call({ store: { lookup: async () => ({ ...good, role: "admin" }) } });
  assert.equal(r.req.user.role, "user");
}
// geçersiz/iptal/süresi dolmuş: depo null -> hepsi aynı yanıt
{
  const r = await call({ store: { lookup: async () => null } });
  assert.equal(r.res.statusCode, 401); assert.equal(r.res.body.code, "PAT_INVALID"); assert.equal(r.nextCalled, false);
  const malformed = await call({ bearer: "dvp_nope", store });
  assert.equal(malformed.res.statusCode, 401); assert.equal(malformed.res.body.code, "PAT_INVALID");
  assert.deepEqual(malformed.res.body, r.res.body);
}
// DB hatası -> 503, asla next
{
  const r = await call({ store: { lookup: async () => { throw new Error("db down"); } } });
  assert.equal(r.res.statusCode, 503); assert.equal(r.res.body.code, "AUTH_UNAVAILABLE"); assert.equal(r.nextCalled, false);
  const unwired = await call({ store: null });
  assert.equal(unwired.res.statusCode, 503); assert.equal(unwired.nextCalled, false);
}
// Internal: kapatılmış / süresi dolmuş hesabın anahtarı reddedilir; durum okunamazsa 503
{
  setAgentAccountBlockLookup(async (userId) => (userId === "user-1" ? "ACCOUNT_DISABLED" : null));
  const disabled = await call({ store });
  assert.equal(disabled.res.statusCode, 401); assert.equal(disabled.res.body.code, "ACCOUNT_DISABLED"); assert.equal(disabled.nextCalled, false);
  setAgentAccountBlockLookup(async () => "ACCOUNT_EXPIRED");
  const expired = await call({ store });
  assert.equal(expired.res.statusCode, 401); assert.equal(expired.res.body.code, "ACCOUNT_EXPIRED");
  setAgentAccountBlockLookup(async () => { throw new Error("redis"); });
  const failing = await call({ store });
  assert.equal(failing.res.statusCode, 503); assert.equal(failing.res.body.code, "AUTH_UNAVAILABLE"); assert.equal(failing.nextCalled, false);
  setAgentAccountBlockLookup(null);
  assert.equal((await call({ store })).nextCalled, true);
}
// hız sınırı hatası -> 503; sınır aşımı -> devam yok
{
  const r = await call({ store: { ...store, limit: async () => { throw new Error("redis"); } } });
  assert.equal(r.res.statusCode, 503); assert.equal(r.nextCalled, false);
  const blocked = await call({ store: { ...store, limit: async () => false } });
  assert.equal(blocked.nextCalled, false);
}
// kapsam / rota
{
  const scope = await call({ method: "POST", route: "/deployments/:id/deploy", store });
  assert.equal(scope.res.statusCode, 403); assert.equal(scope.res.body.code, "PAT_SCOPE_MISSING"); assert.equal(scope.res.body.scope, "deploy");
  const route = await call({ method: "PATCH", route: "/me", store });
  assert.equal(route.res.statusCode, 403); assert.equal(route.res.body.code, "PAT_ROUTE_NOT_ALLOWED");
  const mgmt = await call({ method: "GET", route: "/me/access-tokens", store });
  assert.equal(mgmt.res.body.code, "PAT_ROUTE_NOT_ALLOWED");
}
// JWT yolu değişmedi: noktalı, dvp_ olmayan jeton eski davranışla reddedilir
{
  const r = await call({ bearer: "abc.def", store });
  assert.equal(r.res.statusCode, 401); assert.equal(r.res.body.code, "NO_SESSION");
}
console.log("✓ PAT: biçim, izin listesi, kapsam, bayrak, kapalı-başarısızlık ve yönetici rolü sızıntısı sınandı");

// Ön süzgeç (router.use katmanı): somut yol -> izin listesi
{
  const f = (method, path, scopes) => pat.checkPatPathPrefilter({ method, path, scopes });
  assert.equal(f("GET", "/api/services/abc", ["read"]).ok, true);
  assert.equal(f("GET", "/api/deployments/status", ["read"]).ok, true);
  assert.equal(f("POST", "/api/deployments/abc/deploy", ["read"]).code, "PAT_SCOPE_MISSING");
  assert.equal(f("POST", "/api/deployments/abc/deploy", ["read", "deploy"]).ok, true);
  assert.equal(f("DELETE", "/api/deployments/abc", ["read", "deploy", "env"]).code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal(f("GET", "/api/deployments/abc/builds/b/resource-usage", ["read"]).code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal(f("GET", "/api/admin/users", ["read"]).code, "PAT_ROUTE_NOT_ALLOWED");
  for (const [m, p] of [["GET", ""], ["POST", "/approve"], ["POST", "/deny"]]) {
    assert.equal(f(m, `/api/admin/mcp-approvals/apr_admin_abcdefghijklmnopqrstuv${p}`, ["read", "deploy", "env"]).code, "PAT_ROUTE_NOT_ALLOWED", `${m} ${p}`);
  }
  assert.equal(f("GET", "/api/services/abc/../x", ["read"]).code, "PAT_ROUTE_NOT_ALLOWED");
  // Proje oluşturma + alan adı: deploy kapsamı; hizmet oluşturma/satın alma ve hesap alan adları kapalı
  assert.equal(f("POST", "/api/services/abc/deployments", ["read"]).code, "PAT_SCOPE_MISSING");
  assert.equal(f("POST", "/api/services/abc/deployments", ["read", "deploy"]).ok, true);
  assert.equal(f("PATCH", "/api/deployments/abc/domain", ["read", "env"]).code, "PAT_SCOPE_MISSING");
  assert.equal(f("DELETE", "/api/deployments/abc/domain", ["read", "deploy"]).ok, true);
  assert.equal(f("GET", "/api/github/repositories", ["read"]).ok, true);
  assert.equal(f("POST", "/api/domains/connections/abc/check", ["read"]).ok, true);
  assert.equal(f("POST", "/api/services", ["read", "deploy", "env"]).code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal(f("POST", "/api/account-domains", ["read", "deploy", "env"]).code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal(f("GET", "/api/github/status", ["read", "deploy", "env"]).code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal(f("POST", "/api/deployments/inspect-repository", ["read", "deploy", "env"]).code, "PAT_ROUTE_NOT_ALLOWED");
}
// Rota çözülmeden çağrıldığında (router.use) yalnız ön süzgeç; hız sınırı çalışmaz, son geçiş kesin karar verir
{
  process.env.AGENT_TOKENS_ENABLED = "true";
  let limited = 0;
  setPatStore({ lookup: async () => good, touch: async () => {}, limit: async () => { limited += 1; return true; } });
  const req = { headers: { authorization: `Bearer ${token}` }, method: "DELETE", baseUrl: "/api", path: "/deployments/abc" };
  const res = response();
  let nextCalled = false;
  await requireAuth(req, res, () => { nextCalled = true; });
  assert.equal(res.body.code, "PAT_ROUTE_NOT_ALLOWED"); assert.equal(nextCalled, false);
  const ok = { headers: { authorization: `Bearer ${token}` }, method: "GET", baseUrl: "/api", path: "/services/abc" };
  nextCalled = false;
  await requireAuth(ok, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true); assert.equal(limited, 0);
  // aynı istek rota seviyesinde tekrar: kesin karar + tek hız sınırı sayacı
  ok.route = { path: "/services/:id" };
  nextCalled = false;
  await requireAuth(ok, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true); assert.equal(limited, 1);
}
console.log("✓ PAT: ön süzgeç ve çift geçiş");

// Ortam değişkeni değerleri PAT yanıtında asla bulunmaz
{
  const out = pat.stripEnvValues([
    { uuid: "1", key: "A", value: "s3cret", is_buildtime: false },
    { uuid: "2", key: "B", value: "", is_buildtime: true },
    { uuid: "3", key: "C", is_buildtime: false },
  ]);
  assert.deepEqual(out.map((e) => e.has_value), [true, false, false]);
  assert.equal(out.some((e) => "value" in e), false);
  assert.equal(JSON.stringify(out).includes("s3cret"), false);
  assert.equal(pat.stripEnvValues(undefined), undefined);
}
console.log("✓ PAT: env değerleri soyuluyor");

// Veritabanı yanıtlarında sır/bağlantı alanı PAT'a ulaşmaz (izin listesiyle süzülür)
{
  const out = pat.stripDatabaseSecrets([{
    id: "d1", service_id: "s1", name: "db", engine: "POSTGRESQL", database_name: "app", status: "RUNNING",
    created_at: "t", updated_at: "t", service_label: "Shop", service_status: "ACTIVE",
    internal_endpoint: "abc.internal:5432", password: "pw-leak", url: "postgres://u:pw@h/db",
    connection_string: "postgres://x", username: "root", coolify_uuid: "cu",
  }]);
  const text = JSON.stringify(out);
  for (const leak of ["internal", "pw-leak", "postgres://", "root", "cu\""]) assert.equal(text.includes(leak), false, leak);
  assert.equal(out[0].status, "RUNNING");
  assert.equal(out[0].engine, "POSTGRESQL");
  assert.equal(pat.stripDatabaseSecrets(undefined), undefined);
}
console.log("✓ PAT: veritabanı alanları süzülüyor");

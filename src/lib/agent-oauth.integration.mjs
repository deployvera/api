import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import postgres from "postgres";
import bcrypt from "bcryptjs";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const { issueToken } = await import("./session.js");
const redis = (await import("../config/redis.js")).default;
const { pkceChallengeFor } = await import("./agent-oauth.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });

function start(port, oauth) {
  const child = spawn(process.execPath, ["src/index.js"], {
    env: { ...process.env, PORT: String(port), AGENT_TOKENS_ENABLED: "true", AGENT_OAUTH_ENABLED: oauth,
      PANEL_URL: "https://deployvera.com", BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.logs = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (v) => { child.logs = (child.logs + v).slice(-4000); });
  return child;
}
async function ready(base, child) {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok || (await fetch(`${base}/health`)).ok) return; } catch { /* henüz açılmadı */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`sunucu açılmadı\n${child.logs}`);
}
const call = (root) => async (path, { method = "GET", bearer, body, headers = {}, form } = {}) => {
  const response = await fetch(root + path, {
    method,
    headers: {
      ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : { "Content-Type": "application/json" }),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...headers,
    },
    ...(form ? { body: new URLSearchParams(form).toString() } : body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
};

const ROOT_ON = "http://127.0.0.1:15871";
const ROOT_OFF = "http://127.0.0.1:15872";
const on = start(15871, "true");
const off = start(15872, "false");
const userIds = [];
const testPassword = `pw-${crypto.randomUUID()}`;
const testHash = bcrypt.hashSync(testPassword, 4);
const RESOURCE = "https://mcp.deployvera.com/mcp";
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
try {
  await Promise.all([ready(ROOT_ON, on), ready(ROOT_OFF, off)]);
  const resetLimits = async (...names) => {
    for (const name of names) { const keys = await redis.keys(`rl:${name}:*`); if (keys.length) await redis.del(keys); }
  };
  const http = call(ROOT_ON);
  // Testte çok sayıda değiştirici istek var; kullanıcı başına sınırlayıcıyı sıfırla.
  const api = async (path, opts) => { if (opts?.method) await resetLimits("deployment-mutation", "environment-mutation", "deployment-create"); return http(`/api${path}`, opts); };
  const httpOff = call(ROOT_OFF);
  const apiOff = async (path, opts) => { if (opts?.method) await resetLimits("deployment-mutation"); return httpOff(`/api${path}`, opts); };
  const mk = async (role) => {
    const [row] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`oauth-${crypto.randomUUID()}@example.test`}, ${testHash}, ${role}, 'ACTIVE', true) RETURNING id, email`;
    userIds.push(row.id);
    return { ...row, jwt: issueToken({ id: row.id, email: row.email, role }).token };
  };
  await resetLimits("account-reauth", "oauth-register", "oauth-token", "oauth-authorize", "approvals");
  const reauth = async (client, user, method, path) => {
    await resetLimits("account-reauth", "oauth-authorize", "oauth-token"); // testte çok sayıda akış var
    const grant = await client("/account/reauth", { method: "POST", bearer: user.jwt, body: { password: testPassword, method, path } });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    return { "X-Account-Reauth": grant.body.token };
  };
  const alice = await mk("user");
  const bob = await mk("user");
  const admin = await mk("admin");

  // ---------- AS meta verisi / CORS ----------
  const meta = await http("/.well-known/oauth-authorization-server");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.token_endpoint, "https://api.deployvera.com/oauth/token");
  assert.deepEqual(meta.body.code_challenge_methods_supported, ["S256"]);
  const preflight = await fetch(`${ROOT_ON}/oauth/token`, { method: "OPTIONS", headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST" } });
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

  // ---------- Bayrak kapalı ----------
  for (const [path, opts] of [
    ["/.well-known/oauth-authorization-server", {}], ["/oauth/token", { method: "POST", form: { grant_type: "authorization_code" } }],
    ["/oauth/register", { method: "POST", body: { redirect_uris: ["https://a.example/cb"] } }], ["/oauth/revoke", { method: "POST", form: { token: "x" } }],
  ]) assert.equal((await httpOff(path, opts)).status, 404, path);
  assert.equal((await apiOff("/oauth/authorize/preview", { bearer: alice.jwt })).status, 404);
  assert.equal((await apiOff("/me/oauth-grants", { bearer: alice.jwt })).status, 404);
  assert.equal((await apiOff("/services", { bearer: `dvo_${"A".repeat(43)}` })).body.code, "PAT_DISABLED");
  assert.equal((await apiOff("/services", { bearer: `dvo_${"A".repeat(43)}` })).status, 401);

  // ---------- İstemci kaydı (DCR) ----------
  const REDIRECT = "http://127.0.0.1:8123/callback";
  const reg = await http("/oauth/register", { method: "POST", body: { client_name: "Test Agent", redirect_uris: [REDIRECT] } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert.match(reg.body.client_id, /^dvc_/);
  const clientId = reg.body.client_id;
  assert.equal((await http("/oauth/register", { method: "POST", body: { redirect_uris: ["javascript:alert(1)"] } })).status, 400);

  // CIMD: özel/çözülemeyen adresler istemci olarak kabul edilmez
  for (const bad of ["https://localhost/c.json", "https://127.0.0.1/c.json", "https://nonexistent.invalid/client.json"]) {
    const p = await api(`/oauth/authorize/preview?${new URLSearchParams({ client_id: bad, redirect_uri: REDIRECT })}`, { bearer: alice.jwt });
    assert.equal(p.status, 400); assert.equal(p.body.error, "invalid_client", bad);
  }

  const authParams = (extra = {}) => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    return { verifier, params: {
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkceChallengeFor(verifier),
      code_challenge_method: "S256", state: "st-1", scope: "read deploy env", resource: RESOURCE, ...extra } };
  };
  const approve = async (user, params, extra = {}) => {
    const headers = await reauth(api, user, "POST", "/oauth/authorize/approve");
    return api("/oauth/authorize/approve", { method: "POST", bearer: user.jwt, headers,
      body: { ...params, scopes: ["read", "deploy", "env"], expiresInDays: 30, ...extra } });
  };
  const codeFrom = (redirectTo) => {
    const url = new URL(redirectTo);
    return { code: url.searchParams.get("code"), state: url.searchParams.get("state"), iss: url.searchParams.get("iss"), error: url.searchParams.get("error"), url };
  };
  const token = (form, headers) => http("/oauth/token", { method: "POST", form, headers });
  const fullFlow = async (user = alice, extra = {}, approveExtra = {}) => {
    const { verifier, params } = authParams(extra);
    const approved = await approve(user, params, approveExtra);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const c = codeFrom(approved.body.redirectTo);
    assert.match(c.code, /^dva_/); assert.equal(c.state, "st-1"); assert.equal(c.iss, "https://api.deployvera.com");
    return { verifier, params, code: c.code };
  };
  const exchange = ({ verifier, params, code }, over = {}) => token({
    grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: params.redirect_uri,
    client_id: params.client_id, resource: RESOURCE, ...over });

  // ---------- Önizleme ----------
  const { verifier: v0, params: p0 } = authParams();
  const preview = await api(`/oauth/authorize/preview?${new URLSearchParams(p0)}`, { bearer: alice.jwt });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.client.name, "Test Agent"); assert.equal(preview.body.client.verified, false);
  assert.equal(preview.body.client.host_of_redirect, "127.0.0.1:8123"); assert.equal(preview.body.resourceName, "DeployVera MCP");
  assert.equal((await api(`/oauth/authorize/preview?${new URLSearchParams(p0)}`)).status, 401, "oturumsuz önizleme yok");
  void v0;
  const badPreview = async (patch) => (await api(`/oauth/authorize/preview?${new URLSearchParams({ ...p0, ...patch })}`, { bearer: alice.jwt }));
  let r = await badPreview({ resource: "https://evil.example.com/mcp" });
  assert.equal(r.status, 400); assert.equal(r.body.error, "invalid_target"); assert.match(r.body.redirectTo, /error=invalid_target/);
  r = await badPreview({ redirect_uri: "http://127.0.0.1:8123/other" });
  assert.equal(r.body.error, "invalid_request"); assert.equal(r.body.redirectTo, undefined, "doğrulanmamış redirect'e yönlendirme yok");
  r = await badPreview({ redirect_uri: "https://evil.example.com/cb" });
  assert.equal(r.body.redirectTo, undefined);
  assert.equal((await badPreview({ code_challenge_method: "plain" })).body.error, "invalid_request");
  assert.equal((await badPreview({ scope: "read admin" })).body.error, "invalid_scope");
  assert.equal((await badPreview({ resource: undefined })).body.error, "invalid_target");
  // Loopback: kayıtlı 8123 yerine başka port da kabul
  assert.equal((await badPreview({ redirect_uri: "http://127.0.0.1:60001/callback" })).status, 200);

  // ---------- Onay: yeniden doğrulama + doğrulamalar ----------
  const noReauth = await api("/oauth/authorize/approve", { method: "POST", bearer: alice.jwt, body: { ...p0, scopes: ["read"] } });
  assert.equal(noReauth.status, 401); assert.equal(noReauth.body.code, "ACCOUNT_REAUTH_REQUIRED");
  assert.equal((await approve(alice, p0, { scopes: ["deploy"] })).status, 400, "read zorunlu");
  assert.equal((await approve(alice, { ...p0, scope: "read" }, { scopes: ["read", "env"] })).body.error, "invalid_scope", "istenenin dışına çıkılamaz");
  assert.equal((await approve(alice, p0, { expiresInDays: 7 })).status, 400);
  // Başka yola bağlı yeniden doğrulama kullanılamaz
  const wrongPath = await reauth(api, alice, "POST", "/me/access-tokens");
  const wp = await api("/oauth/authorize/approve", { method: "POST", bearer: alice.jwt, headers: wrongPath, body: { ...p0, scopes: ["read"] } });
  assert.equal(wp.status, 401);
  // Ret
  const denied = await api("/oauth/authorize/deny", { method: "POST", bearer: alice.jwt, body: p0 });
  assert.equal(codeFrom(denied.body.redirectTo).error, "access_denied");

  // Yönetici MFA'sız onaylayamaz
  const adminTry = await api("/oauth/authorize/approve", { method: "POST", bearer: admin.jwt, body: { ...p0, scopes: ["read"] } });
  assert.equal(adminTry.status, 403); assert.equal(adminTry.body.code, "ADMIN_MFA_REQUIRED");

  // ---------- Tam akış ----------
  const [svc] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency,
    cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${alice.id}, 'container-basic', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 1) RETURNING id`;
  const [dep] = await owner`INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
    VALUES (${svc.id}, ${alice.id}, 'oauth-test', 'https://github.com/example/oauth-test', ${`oa-${crypto.randomUUID()}`}, 'STOPPED') RETURNING id`;
  const flow = await fullFlow();
  const tok = await exchange(flow);
  assert.equal(tok.status, 200, JSON.stringify(tok.body));
  assert.match(tok.body.access_token, /^dvo_[A-Za-z0-9_-]{43}$/); assert.match(tok.body.refresh_token, /^dvr_/);
  assert.equal(tok.body.token_type, "Bearer"); assert.equal(tok.body.expires_in, 3600); assert.equal(tok.body.scope, "read deploy env");
  assert.equal(tok.headers.get("cache-control"), "no-store");
  const dvo = tok.body.access_token;
  const [stored] = await owner`SELECT t.token_hash, t.kind FROM oauth_tokens t WHERE t.token_hash = ${sha(dvo)}`;
  assert.equal(stored.kind, "access");
  assert.equal(JSON.stringify(await owner`SELECT * FROM oauth_tokens`).includes(dvo), false, "düz metin saklanmamalı");
  const listedProjects = await api("/deployments", { bearer: dvo });
  assert.equal(listedProjects.status, 200, JSON.stringify(listedProjects.body));
  assert.deepEqual(listedProjects.body.deployments.map((d) => d.id), [dep.id]);
  assert.equal((await api("/services", { bearer: dvo })).status, 200);
  // aynı izin listesi: hesap/yönetim yok, yönetim uçları dvo_ ile kapalı
  for (const [path, method] of [["/me", "GET"], ["/admin/users", "GET"], ["/services", "POST"], ["/me/access-tokens", "GET"],
    ["/me/oauth-grants", "GET"], ["/oauth/authorize/preview", "GET"], ["/me/approvals", "GET"], [`/approvals/apr_${"a".repeat(24)}`, "GET"]]) {
    const x = await api(path, { method, bearer: dvo });
    assert.equal(x.status, 403, `${method} ${path}`); assert.equal(x.body.code, "PAT_ROUTE_NOT_ALLOWED");
  }
  assert.equal((await api("/oauth/authorize/approve", { method: "POST", bearer: dvo, body: {} })).body.code, "PAT_ROUTE_NOT_ALLOWED");
  const grants = await api("/me/oauth-grants", { bearer: alice.jwt });
  assert.equal(grants.status, 200); const grantRow = grants.body.grants.find((g) => g.clientName === "Test Agent");
  assert.deepEqual(grantRow.scopes, ["read", "deploy", "env"]); assert.equal(grantRow.requireDeployApproval, false);
  assert.equal((await api("/me/oauth-grants", { bearer: bob.jwt })).body.grants.length, 0);
  assert.equal((await api(`/me/oauth-grants/${grantRow.id}`, { method: "DELETE", bearer: bob.jwt })).status, 404, "başkasının bağlantısı");

  // Hatalı doğrulayıcı / yönlendirme / kaynak / istemci
  for (const [label, over, errorCode] of [
    ["verifier", { code_verifier: "z".repeat(43) }, "invalid_grant"],
    ["redirect", { redirect_uri: "http://127.0.0.1:9999/callback" }, "invalid_grant"],
    ["client", { client_id: "dvc_" + "x".repeat(30) }, "invalid_grant"],
    ["resource", { resource: "https://evil.example.com/mcp" }, "invalid_target"],
  ]) {
    const f = await fullFlow();
    const bad = await exchange(f, over);
    assert.equal(bad.status, 400, label); assert.equal(bad.body.error, errorCode, label);
    // Yanlış denemeden sonra kod yanmıştır
    assert.equal((await exchange(f)).body.error, "invalid_grant", `${label}: kod yanmalı`);
  }
  assert.equal((await token({ grant_type: "password" })).body.error, "unsupported_grant_type");
  assert.equal((await token({ grant_type: "authorization_code", code: "dva_bad" })).status, 400);
  const invalidCodeFields = {
    grant_type: "authorization_code", code: `dva_${"x".repeat(43)}`, code_verifier: "v".repeat(43),
    client_id: clientId, redirect_uri: REDIRECT, resource: RESOURCE,
  };
  const invalidFormCode = await token(invalidCodeFields, {
    "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
  });
  assert.equal(invalidFormCode.body.error, "invalid_grant", JSON.stringify(invalidFormCode.body));
  const invalidJsonCode = await http("/oauth/token", { method: "POST", body: invalidCodeFields });
  assert.equal(invalidJsonCode.body.error, "invalid_grant", JSON.stringify(invalidJsonCode.body));

  // Kod yeniden kullanımı: bağlantı iptal
  const reuse = await fullFlow();
  const first = await exchange(reuse);
  assert.equal(first.status, 200);
  assert.equal((await api("/services", { bearer: first.body.access_token })).status, 200);
  assert.equal((await exchange(reuse)).body.error, "invalid_grant");
  const dead = await api("/services", { bearer: first.body.access_token });
  assert.equal(dead.status, 401); assert.equal(dead.body.code, "PAT_INVALID");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, client_id: clientId })).body.error, "invalid_grant");

  // Yenileme rotasyonu + eski jeton yeniden kullanımı
  const rot = await fullFlow();
  const t1 = (await exchange(rot)).body;
  const refreshed = await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: clientId });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  const t2 = refreshed.body;
  assert.notEqual(t2.refresh_token, t1.refresh_token); assert.notEqual(t2.access_token, t1.access_token);
  assert.equal((await api("/services", { bearer: t2.access_token })).status, 200);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: "dvc_" + "y".repeat(30) })).body.error, "invalid_grant", "başka istemci");
  const replay = await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: clientId });
  assert.equal(replay.body.error, "invalid_grant");
  assert.equal((await api("/services", { bearer: t2.access_token })).body.code, "PAT_INVALID", "yeniden kullanım bağlantıyı öldürmeli");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: clientId })).body.error, "invalid_grant");

  // Kapsam daraltma (onayda ve yenilemede)
  const narrowFlow = await fullFlow(alice, {}, { scopes: ["read", "deploy"] });
  const nt = (await exchange(narrowFlow)).body;
  assert.equal(nt.scope, "read deploy");
  assert.equal((await api(`/deployments/${dep.id}/envs`, { bearer: nt.access_token })).body.code, "PAT_SCOPE_MISSING");
  const widened = await token({ grant_type: "refresh_token", refresh_token: nt.refresh_token, client_id: clientId, scope: "read deploy env" });
  assert.equal(widened.body.error, "invalid_scope");
  const narrowed = await token({ grant_type: "refresh_token", refresh_token: nt.refresh_token, client_id: clientId, scope: "read" });
  assert.equal(narrowed.status, 200); assert.equal(narrowed.body.scope, "read");
  assert.equal((await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: narrowed.body.access_token })).body.code, "PAT_SCOPE_MISSING");

  // Bağlantı iptali jetonu anında öldürür
  const rev = await fullFlow();
  const rt = (await exchange(rev)).body;
  const gid = (await api("/me/oauth-grants", { bearer: alice.jwt })).body.grants[0].id;
  assert.equal((await api("/services", { bearer: rt.access_token })).status, 200);
  assert.equal((await api(`/me/oauth-grants/${gid}`, { method: "DELETE", bearer: alice.jwt })).status, 204);
  assert.equal((await api("/services", { bearer: rt.access_token })).body.code, "PAT_INVALID");
  assert.equal((await api(`/me/oauth-grants/${gid}`, { method: "DELETE", bearer: alice.jwt })).status, 404);
  // RFC 7009
  const rv = await fullFlow(); const rvt = (await exchange(rv)).body;
  assert.equal((await http("/oauth/revoke", { method: "POST", form: { token: rvt.refresh_token, client_id: clientId } })).status, 200);
  assert.equal((await api("/services", { bearer: rvt.access_token })).body.code, "PAT_INVALID");
  assert.equal((await http("/oauth/revoke", { method: "POST", form: { token: "garbage" } })).status, 200);
  // Süresi dolan erişim jetonu / bilinmeyen dvo_
  const ex = await fullFlow(); const ext = (await exchange(ex)).body;
  await owner`UPDATE oauth_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = ${sha(ext.access_token)}`;
  const expired = await api("/services", { bearer: ext.access_token });
  assert.equal(expired.status, 401); assert.equal(expired.body.code, "PAT_INVALID");
  assert.deepEqual((await api("/services", { bearer: `dvo_${"B".repeat(43)}` })).body, expired.body);
  // Askıya alınan kullanıcı
  const susp = await mk("user");
  const sf = await fullFlow(susp); const st = (await exchange(sf)).body;
  assert.equal((await api("/services", { bearer: st.access_token })).status, 200);
  await owner`UPDATE users SET status = 'SUSPENDED' WHERE id = ${susp.id}`;
  assert.equal((await api("/services", { bearer: st.access_token })).body.code, "PAT_INVALID");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: st.refresh_token, client_id: clientId })).body.error, "invalid_grant");

  // ---------- Riskli işlem onayları (dvo_) ----------
  const bearerFor = async (opts = {}) => {
    const f = await fullFlow(alice, {}, opts);
    return (await exchange(f)).body.access_token;
  };
  const buildA = crypto.randomUUID(); const buildB = crypto.randomUUID();
  const rollbackPath = (b) => `/deployments/${dep.id}/builds/${b}/rollback`;
  const notApproval = (res, label) => assert.ok(!String(res.body?.code || "").startsWith("APPROVAL_"), `${label}: ${JSON.stringify(res.body)}`);

  const oauthTok = await bearerFor();
  const req1 = await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok });
  assert.equal(req1.status, 403); assert.equal(req1.body.code, "APPROVAL_REQUIRED");
  assert.match(req1.body.approvalId, /^apr_/); assert.equal(req1.body.approvalUrl, `https://deployvera.com/approve/${req1.body.approvalId}`);
  assert.ok(new Date(req1.body.expiresAt) > new Date()); assert.equal(req1.body.action.kind, "rollback");
  assert.equal(req1.body.action.projectName, "oauth-test"); assert.match(req1.body.action.detail, new RegExp(buildA.slice(0, 8)));
  const approvalId = req1.body.approvalId;
  const again = await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok });
  assert.equal(again.body.approvalId, approvalId, "aynı istek için bekleyen onay yeniden kullanılır");
  const hdr = (id) => ({ "X-DeployVera-Approval": id });
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr(approvalId) })).body.code, "APPROVAL_PENDING");
  // Durum: yalnız isteyen jeton
  assert.equal((await api(`/approvals/${approvalId}/status`, { bearer: oauthTok })).body.status, "pending");
  const otherTok = await bearerFor();
  assert.equal((await api(`/approvals/${approvalId}/status`, { bearer: otherTok })).status, 404, "başka jeton durumu göremez");
  assert.equal((await api(`/approvals/${approvalId}/status`, { bearer: alice.jwt })).body.status, "pending");
  assert.equal((await api(`/approvals/${approvalId}/status`, { bearer: bob.jwt })).status, 404);
  // Oturum: listele / görüntüle
  const pend = await api("/me/approvals?status=pending", { bearer: alice.jwt });
  assert.ok(pend.body.approvals.some((a) => a.id === approvalId));
  assert.equal((await api(`/approvals/${approvalId}`, { bearer: alice.jwt })).body.approval.action.kind, "rollback");
  assert.equal((await api(`/approvals/${approvalId}`, { bearer: bob.jwt })).status, 404);
  // Onay: yeniden doğrulama şart ve onay kimliğine bağlı
  assert.equal((await api(`/approvals/${approvalId}/approve`, { method: "POST", bearer: alice.jwt })).body.code, "ACCOUNT_REAUTH_REQUIRED");
  const wrongApprovalReauth = await reauth(api, alice, "POST", `/approvals/apr_${"z".repeat(24)}/approve`);
  assert.equal((await api(`/approvals/${approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: wrongApprovalReauth })).status, 401);
  assert.equal((await api(`/approvals/${approvalId}/approve`, { method: "POST", bearer: bob.jwt, headers: await reauth(api, bob, "POST", `/approvals/${approvalId}/approve`) })).status, 404, "başkasının onayı");
  assert.equal((await api(`/approvals/${approvalId}/approve`, { method: "POST", bearer: oauthTok })).body.code, "PAT_ROUTE_NOT_ALLOWED", "jeton kendini onaylayamaz");
  const ok = await api(`/approvals/${approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(api, alice, "POST", `/approvals/${approvalId}/approve`) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.approval.status, "approved");
  assert.equal((await api(`/approvals/${approvalId}/status`, { bearer: oauthTok })).body.status, "approved");
  // Farklı gövde / parametre / jeton -> APPROVAL_INVALID (onay yanmaz)
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr(approvalId), body: { x: 1 } })).body.code, "APPROVAL_INVALID");
  assert.equal((await api(rollbackPath(buildB), { method: "POST", bearer: oauthTok, headers: hdr(approvalId) })).body.code, "APPROVAL_INVALID");
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: otherTok, headers: hdr(approvalId) })).body.code, "APPROVAL_INVALID");
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr("apr_unknown_unknown_unknown") })).body.code, "APPROVAL_INVALID");
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr("garbage") })).body.code, "APPROVAL_INVALID");
  assert.equal((await owner`SELECT status FROM agent_approvals WHERE id = ${approvalId}`)[0].status, "approved", "başarısız denemeler onayı tüketmemeli");
  // Doğru yeniden deneme çalışır (kabuk 403 APPROVAL_* değil), ikincisi geçersiz
  const exec = await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr(approvalId) });
  notApproval(exec, "onaylı yeniden deneme");
  assert.equal((await owner`SELECT status FROM agent_approvals WHERE id = ${approvalId}`)[0].status, "used");
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr(approvalId) })).body.code, "APPROVAL_INVALID");
  assert.equal((await api(`/approvals/${approvalId}/status`, { bearer: oauthTok })).body.status, "used");
  // Reddedilen
  const reqD = await api(rollbackPath(buildB), { method: "POST", bearer: oauthTok });
  const denyRes = await api(`/approvals/${reqD.body.approvalId}/deny`, { method: "POST", bearer: alice.jwt });
  assert.equal(denyRes.body.approval.status, "denied");
  assert.equal((await api(rollbackPath(buildB), { method: "POST", bearer: oauthTok, headers: hdr(reqD.body.approvalId) })).body.code, "APPROVAL_DENIED");
  assert.equal((await api(`/approvals/${reqD.body.approvalId}/status`, { bearer: oauthTok })).body.status, "denied");
  assert.equal((await api(`/approvals/${reqD.body.approvalId}/deny`, { method: "POST", bearer: alice.jwt })).status, 409);
  // Süresi dolan
  const reqE = await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok });
  assert.equal(reqE.status, 403, JSON.stringify(reqE.body));
  assert.notEqual(reqE.body.approvalId, approvalId);
  await api(`/approvals/${reqE.body.approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(api, alice, "POST", `/approvals/${reqE.body.approvalId}/approve`) });
  await owner`UPDATE agent_approvals SET expires_at = now() - interval '1 minute' WHERE id = ${reqE.body.approvalId}`;
  assert.equal((await api(rollbackPath(buildA), { method: "POST", bearer: oauthTok, headers: hdr(reqE.body.approvalId) })).body.code, "APPROVAL_EXPIRED");
  assert.equal((await api(`/approvals/${reqE.body.approvalId}/status`, { bearer: oauthTok })).body.status, "expired");
  assert.equal((await api(`/approvals/${reqE.body.approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(api, alice, "POST", `/approvals/${reqE.body.approvalId}/approve`) })).status, 410);
  // JWT oturumu asla onay istemez
  notApproval(await api(rollbackPath(buildA), { method: "POST", bearer: alice.jwt }), "JWT rollback");
  notApproval(await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: alice.jwt }), "JWT deploy");
  // Başkasının projesi: onay oluşmaz
  const bobTok = await (async () => { const f = await fullFlow(bob); return (await exchange(f)).body.access_token; })();
  const foreign = await api(rollbackPath(buildA), { method: "POST", bearer: bobTok });
  assert.equal(foreign.status, 404);
  assert.equal((await owner`SELECT count(*)::int AS n FROM agent_approvals WHERE user_id = ${bob.id}`)[0].n, 0);

  // Env silme: her zaman onay
  const envTok = oauthTok;
  const envDel = await api(`/deployments/${dep.id}/envs/${crypto.randomUUID()}`, { method: "DELETE", bearer: envTok });
  assert.equal(envDel.body.code, "APPROVAL_REQUIRED"); assert.equal(envDel.body.action.kind, "delete_env");

  // Proje oluşturma + alan adı (ajan aracı): her zaman onay; onaydan ÖNCE elenen istekler onay üretmez
  await owner`UPDATE services SET label = 'Alice Starter' WHERE id = ${svc.id}`;
  const [svc2] = await owner`INSERT INTO services (user_id, plan_id, label, status, billing_cycle, unit_price, currency,
    cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${alice.id}, 'container-basic', 'Alice Roomy', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 3) RETURNING id`;
  const approvalCount = async (user) => (await owner`SELECT count(*)::int AS n FROM agent_approvals WHERE user_id = ${user.id}`)[0].n;
  const createPath = (id) => `/services/${id}/deployments`;
  const createBody = { repoUrl: "https://github.com/example/oauth-new", source: "gitea", branch: "main", name: "new-app" };
  const before = await approvalCount(alice);
  const full1 = await api(createPath(svc.id), { method: "POST", bearer: oauthTok, body: createBody });
  assert.equal(full1.status, 409); assert.equal(full1.body.code, "QUOTA_EXCEEDED", "kota dolu: onay istenmeden hata"); assert.equal(full1.body.used, 1);
  for (const [bad, code, status] of [
    [{ ...createBody, envVars: [{ key: "SECRET", value: "x" }] }, "PAT_FIELD_NOT_ALLOWED", 403],
    [{ ...createBody, previewAuth: { enabled: true } }, "PAT_FIELD_NOT_ALLOWED", 403],
    [{ ...createBody, accountSubdomain: { label: "x" } }, "PAT_FIELD_NOT_ALLOWED", 403],
    [{ ...createBody, repoUrl: "http://github.com/example/x" }, "REPO_URL_INVALID", 400],
    [{ ...createBody, branch: "../x" }, "BRANCH_INVALID", 400],
  ]) {
    const r = await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: bad });
    assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.code, code);
  }
  assert.equal(await approvalCount(alice), before, "elenen istekler onay üretmemeli");
  assert.equal((await api(createPath(crypto.randomUUID()), { method: "POST", bearer: oauthTok, body: createBody })).status, 404);
  const foreignSvc = await api(createPath(svc2.id), { method: "POST", bearer: bobTok, body: createBody });
  assert.equal(foreignSvc.status, 404, "başkasının hizmetine jeton proje oluşturamaz");
  assert.equal(await approvalCount(bob), 0);
  const cr1 = await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: createBody });
  assert.equal(cr1.status, 403, JSON.stringify(cr1.body)); assert.equal(cr1.body.code, "APPROVAL_REQUIRED");
  assert.equal(cr1.body.action.kind, "create_project"); assert.equal(cr1.body.action.projectName, "Alice Roomy");
  assert.equal(cr1.body.action.repoUrl, "https://github.com/example/oauth-new"); assert.equal(cr1.body.action.branch, "main");
  assert.match(cr1.body.action.detail, /Alice Roomy/); assert.match(cr1.body.action.detail, /oauth-new/); assert.match(cr1.body.action.detail, /dal: main/);
  assert.ok(!JSON.stringify(cr1.body).includes("SECRET"));
  assert.equal((await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: createBody })).body.approvalId, cr1.body.approvalId, "aynı istek aynı onayı yeniden kullanır");
  // Onay bekleyen/başka gövde: APPROVAL_PENDING / APPROVAL_INVALID
  assert.equal((await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: createBody, headers: hdr(cr1.body.approvalId) })).body.code, "APPROVAL_PENDING");
  await api(`/approvals/${cr1.body.approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(api, alice, "POST", `/approvals/${cr1.body.approvalId}/approve`) });
  assert.equal((await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: { ...createBody, branch: "dev" }, headers: hdr(cr1.body.approvalId) })).body.code, "APPROVAL_INVALID", "gövde onaya bağlı");
  assert.equal((await api(createPath(svc.id), { method: "POST", bearer: oauthTok, body: createBody, headers: hdr(cr1.body.approvalId) })).status, 409, "başka hizmet: ön kontrol");
  const crExec = await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: createBody, headers: hdr(cr1.body.approvalId) });
  notApproval(crExec, "onaylı proje oluşturma"); // gerçek oluşturma Gitea yapılandırılmadığı için kaynak denetiminde durur
  assert.equal((await owner`SELECT status FROM agent_approvals WHERE id = ${cr1.body.approvalId}`)[0].status, "used");
  assert.equal((await owner`SELECT count(*)::int AS n FROM deployments WHERE service_id = ${svc2.id}`)[0].n, 0);
  assert.equal((await api(createPath(svc2.id), { method: "POST", bearer: oauthTok, body: createBody, headers: hdr(cr1.body.approvalId) })).body.code, "APPROVAL_INVALID", "tek kullanımlık");
  // Oturum (JWT) akışı onay istemez ve gövde kısıtı jetona özgüdür
  notApproval(await api(createPath(svc2.id), { method: "POST", bearer: alice.jwt, body: { ...createBody, envVars: [{ key: "A", value: "b" }] } }), "JWT proje oluşturma");
  // Salt okunur jeton izin listesindeki rotayı kapsamsız kullanamaz
  const readTok = await bearerFor({ scopes: ["read"] });
  assert.equal((await api(createPath(svc2.id), { method: "POST", bearer: readTok, body: createBody })).body.code, "PAT_SCOPE_MISSING");
  // Hizmet oluşturma/satın alma jetona kapalı
  assert.equal((await api("/services", { method: "POST", bearer: oauthTok, body: { planId: "container-basic" } })).body.code, "PAT_ROUTE_NOT_ALLOWED");
  // Jeton için /services yanıtı süzülmüş: iç alanlar yok, kota alanları var
  const ownServices = (await api("/services", { bearer: oauthTok })).body.services;
  const roomy = ownServices.find((x) => x.id === svc2.id);
  assert.equal(roomy.app_quota, 3); assert.equal(roomy.deployment_count, 0); assert.equal(roomy.label, "Alice Roomy");
  for (const hidden of ["user_id", "unit_price", "plan_id", "coolify_project_uuid"]) assert.equal(hidden in roomy, false, hidden);
  // Depo listeleri jetona açık ve yalnız süzülmüş alanlar; hesap bağlı değilse okunur bir hata
  for (const path of ["/github/repositories", "/gitlab/repositories"]) {
    const r = await api(path, { bearer: oauthTok });
    assert.notEqual(r.body?.code, "PAT_ROUTE_NOT_ALLOWED", path);
    assert.notEqual(r.status, 401, path);
    assert.ok(!JSON.stringify(r.body).includes("token"), `${path} belirteç sızdırmamalı`);
  }

  // Alan adı: doğrulama başlatma onaysız; bağlama (PATCH) ve kaldırma (DELETE) her zaman onaylı
  await owner`UPDATE deployments SET domain = 'https://oauth-test.nimbusapp.com' WHERE id = ${dep.id}`;
  const domainPath = `/deployments/${dep.id}/domain`;
  const v1 = await api(`${domainPath}/verification`, { method: "POST", bearer: oauthTok, body: { domain: "app.deployvera-agent-test.example", includeWww: false } });
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  assert.equal(v1.body.verification.recordType, "TXT"); assert.match(v1.body.verification.recordValue, /^deployvera-verification=/);
  assert.ok(v1.body.verification.records.some((r) => r.type === "CNAME" && r.value === "oauth-test.nimbusapp.com"));
  assert.ok(!JSON.stringify(v1.body).includes("coolify_app_uuid"));
  assert.equal((await api(`${domainPath}/verification`, { method: "POST", bearer: oauthTok, body: { domain: "app.deployvera-agent-test.example", ownershipProven: true } })).body.code, "PAT_FIELD_NOT_ALLOWED");
  assert.equal((await api(`${domainPath}/verification`, { method: "POST", bearer: oauthTok, body: { domain: "localhost" } })).body.code, "CUSTOM_DOMAIN_INVALID");
  assert.equal((await api(`${domainPath}/verification`, { method: "POST", bearer: bobTok, body: { domain: "x.example.com" } })).status, 404);
  const dBefore = await approvalCount(alice);
  // DNS/TXT yokken PATCH: onay istenmez, "henüz doğrulanmadı" hatası döner (TXT kaydı yayınlanmadı)
  const notReady = await api(domainPath, { method: "PATCH", bearer: oauthTok, body: { domain: "app.deployvera-agent-test.example", includeWww: false } });
  assert.equal(notReady.status, 422, JSON.stringify(notReady.body)); assert.equal(notReady.body.code, "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY");
  assert.equal((await api(domainPath, { method: "PATCH", bearer: oauthTok, body: { domain: "other.example" } })).body.code, "CUSTOM_DOMAIN_OWNERSHIP_REQUIRED");
  assert.equal((await api(domainPath, { method: "PATCH", bearer: oauthTok, body: { domain: "a.example", ownershipProven: true } })).body.code, "PAT_FIELD_NOT_ALLOWED");
  assert.equal(await approvalCount(alice), dBefore, "DNS hazır değilken onay üretilmemeli");
  assert.equal((await api(domainPath, { method: "PATCH", bearer: bobTok, body: { domain: "x.example.com" } })).status, 404);
  assert.equal((await api(domainPath, { method: "DELETE", bearer: oauthTok })).body.code, "CUSTOM_DOMAIN_NOT_CONNECTED", "bağlı alan adı yok: onay istenmez");
  assert.equal(await approvalCount(alice), dBefore);
  await owner`UPDATE deployments SET custom_domain = 'shop.example.com' WHERE id = ${dep.id}`;
  const rm1 = await api(domainPath, { method: "DELETE", bearer: oauthTok });
  assert.equal(rm1.status, 403, JSON.stringify(rm1.body)); assert.equal(rm1.body.code, "APPROVAL_REQUIRED");
  assert.equal(rm1.body.action.kind, "remove_domain"); assert.equal(rm1.body.action.domain, "shop.example.com"); assert.equal(rm1.body.action.projectName, "oauth-test");
  assert.equal((await api(domainPath, { method: "DELETE", bearer: bobTok })).status, 404);
  await api(`/approvals/${rm1.body.approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(api, alice, "POST", `/approvals/${rm1.body.approvalId}/approve`) });
  notApproval(await api(domainPath, { method: "DELETE", bearer: oauthTok, headers: hdr(rm1.body.approvalId) }), "onaylı alan adı kaldırma");
  assert.equal((await owner`SELECT status FROM agent_approvals WHERE id = ${rm1.body.approvalId}`)[0].status, "used");
  assert.equal((await api(domainPath, { method: "DELETE", bearer: oauthTok, headers: hdr(rm1.body.approvalId) })).body.code, "APPROVAL_INVALID");
  await owner`UPDATE deployments SET custom_domain = NULL WHERE id = ${dep.id}`;
  // Alan adı kontrolü (okuma kapsamı): bağlı alan adı yokken okunur hata
  assert.equal((await api(`/domains/connections/${dep.id}/check`, { method: "POST", bearer: readTok })).body.code, "CUSTOM_DOMAIN_NOT_CONNECTED");
  assert.equal((await api(`/domains/connections/${dep.id}/check`, { method: "POST", bearer: bobTok })).status, 404);

  // set_domain onayı (DNS yayılımı HTTP testinde taklit edilemez): gerçek onay deposu + ara katman, DNS yerine saplama
  {
    const { default: express } = await import("express");
    const { requireApproval } = await import("./agent-approvals-routes.js");
    const { createAgentProjectGuards } = await import("./agent-project-routes.js");
    const guards = createAgentProjectGuards({
      findService: async () => null, countDeployments: async () => 0, resourceUserId: (req) => req.user.id,
      deployErrorResponse: (res, e) => res.status(422).json({ code: e.code }),
      setCustomDomain: async (_u, _d, domain, opts) => { assert.equal(opts.dryRun, true); return { dryRun: true, alreadyAttached: domain === "same.example.com", deployment: { id: dep.id, coolify_app_uuid: "hidden" } }; },
    });
    const tokenId = crypto.randomUUID();
    const app = express(); app.use(express.json());
    const r = express.Router();
    r.patch("/deployments/:id/domain", (req, _res, next) => { req.user = { id: alice.id }; req.pat = { id: tokenId, kind: "oauth", label: "Test Agent", requireDeployApproval: false }; next(); }, guards.tokenDomainGuard, requireApproval, (_req, res) => res.json({ ok: true, executed: true }));
    app.use("/api", r);
    const srv = app.listen(0, "127.0.0.1"); await new Promise((ok) => srv.once("listening", ok));
    const url = `http://127.0.0.1:${srv.address().port}/api/deployments/${dep.id}/domain`;
    const send = async (body, headers = {}) => { const x = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: x.status, body: await x.json() }; };
    try {
      const body = { domain: "Shop.Example.com", includeWww: true };
      const s1 = await send(body);
      assert.equal(s1.status, 403, JSON.stringify(s1.body)); assert.equal(s1.body.code, "APPROVAL_REQUIRED");
      assert.equal(s1.body.action.kind, "set_domain"); assert.equal(s1.body.action.domain, "shop.example.com"); assert.equal(s1.body.action.projectName, "oauth-test");
      assert.match(s1.body.action.detail, /shop\.example\.com/);
      assert.equal((await send(body, hdr(s1.body.approvalId))).body.code, "APPROVAL_PENDING");
      await api(`/approvals/${s1.body.approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(api, alice, "POST", `/approvals/${s1.body.approvalId}/approve`) });
      assert.equal((await send({ domain: "Shop.Example.com", includeWww: false }, hdr(s1.body.approvalId))).body.code, "APPROVAL_INVALID", "includeWww onaya bağlı");
      assert.equal((await send({ domain: "other.example.com", includeWww: true }, hdr(s1.body.approvalId))).body.code, "APPROVAL_INVALID", "alan adı onaya bağlı");
      assert.deepEqual((await send(body, hdr(s1.body.approvalId))).body, { ok: true, executed: true });
      assert.equal((await send(body, hdr(s1.body.approvalId))).body.code, "APPROVAL_INVALID", "tek kullanımlık");
      // Aynı alan adı zaten bağlıysa onay gerekmeden güvenli yanıt; iç alanlar yok
      const same = await send({ domain: "same.example.com" });
      assert.equal(same.status, 200); assert.equal(same.body.deployment.coolify_app_uuid, undefined);
    } finally { srv.closeAllConnections?.(); srv.close(); }
  }

  // Dağıtım: varsayılan onaysız, requireDeployApproval ile onaylı
  notApproval(await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: oauthTok }), "varsayılan deploy");
  const strictTok = await bearerFor({ requireDeployApproval: true });
  const strictGrant = (await api("/me/oauth-grants", { bearer: alice.jwt })).body.grants.find((g) => g.requireDeployApproval);
  assert.ok(strictGrant);
  const sd = await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: strictTok });
  assert.equal(sd.body.code, "APPROVAL_REQUIRED"); assert.equal(sd.body.action.kind, "deploy");
  assert.equal((await api(`/deployments/${dep.id}/repository-commits/abcdef1/deploy`, { method: "POST", bearer: strictTok })).body.action.kind, "deploy_commit");

  // ---------- PAT: onay, requireDeployApproval, bayrak kapalıyken de çalışır ----------
  const mintPat = async (client, user, body) => {
    const headers = await reauth(client, user, "POST", "/me/access-tokens");
    return client("/me/access-tokens", { method: "POST", bearer: user.jwt, body, headers });
  };
  const pat = await mintPat(api, alice, { name: "plain", scopes: ["read", "deploy", "env"] });
  assert.equal(pat.status, 201); assert.equal(pat.body.accessToken.requireDeployApproval, false);
  const strictPat = await mintPat(api, alice, { name: "strict", scopes: ["read", "deploy"], requireDeployApproval: true });
  assert.equal(strictPat.body.accessToken.requireDeployApproval, true);
  assert.equal((await mintPat(api, alice, { name: "bad", scopes: ["read"], requireDeployApproval: "yes" })).body.code, "INVALID_REQUIRE_DEPLOY_APPROVAL");
  assert.equal((await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: strictPat.body.token })).body.code, "APPROVAL_REQUIRED");
  notApproval(await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: pat.body.token }), "PAT varsayılan deploy");
  const patReq = await api(rollbackPath(buildA), { method: "POST", bearer: pat.body.token });
  assert.equal(patReq.body.code, "APPROVAL_REQUIRED");
  // OAuth kapalı sunucuda aynı PAT onay akışı
  const offPat = await mintPat(apiOff, alice, { name: "off", scopes: ["read", "deploy"] });
  const offReq = await apiOff(rollbackPath(buildA), { method: "POST", bearer: offPat.body.token });
  assert.equal(offReq.body.code, "APPROVAL_REQUIRED");
  assert.equal((await apiOff(`/approvals/${offReq.body.approvalId}/status`, { bearer: offPat.body.token })).body.status, "pending");
  assert.equal((await apiOff(`/approvals/${offReq.body.approvalId}/approve`, { method: "POST", bearer: alice.jwt, headers: await reauth(apiOff, alice, "POST", `/approvals/${offReq.body.approvalId}/approve`) })).status, 200);
  notApproval(await apiOff(rollbackPath(buildA), { method: "POST", bearer: offPat.body.token, headers: hdr(offReq.body.approvalId) }), "PAT onaylı");
  assert.equal((await apiOff(rollbackPath(buildA), { method: "POST", bearer: offPat.body.token, headers: hdr(offReq.body.approvalId) })).body.code, "APPROVAL_INVALID");

  // ---------- DCR hız sınırı (10/saat/IP) ----------
  let limited = false;
  for (let i = 0; i < 14 && !limited; i++) {
    const x = await http("/oauth/register", { method: "POST", body: { client_name: "rl", redirect_uris: ["https://a.example/cb"] } });
    if (x.status === 429) { limited = true; assert.ok(x.headers.get("retry-after")); }
  }
  assert.ok(limited, "DCR hız sınırı 429 vermeli");
  console.log("✓ agent OAuth + onay HTTP: akış, PKCE, yeniden kullanım, rotasyon, iptal, onaylar, bayrak, hız sınırı");
} finally {
  on.kill(); off.kill();
  if (userIds.length) {
    await owner`UPDATE users SET role = 'user' WHERE id = ANY(${userIds})`;
    await owner`DELETE FROM user_mfa WHERE user_id = ANY(${userIds})`;
    await owner`DELETE FROM users WHERE id = ANY(${userIds})`;
  }
  await owner`DELETE FROM oauth_clients WHERE client_name IN ('Test Agent', 'rl')`;
  await owner.end();
  await (await import("../config/db.js")).default.end({ timeout: 2 }).catch(() => {}); // ara katman testi uygulama havuzunu açar
  for (const name of ["account-reauth", "oauth-register", "oauth-token", "oauth-authorize", "approvals"]) {
    const keys = await redis.keys(`rl:${name}:*`); if (keys.length) await redis.del(keys);
  }
  redis.disconnect?.();
}

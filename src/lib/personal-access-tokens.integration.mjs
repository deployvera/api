import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import postgres from "postgres";
import bcrypt from "bcryptjs";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const { issueToken } = await import("./session.js");
const redis = (await import("../config/redis.js")).default;
const sqlApp = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });

function start(port, flag, extraEnv = {}) {
  const child = spawn(process.execPath, ["src/index.js"], {
    env: { ...process.env, ...extraEnv, PORT: String(port), AGENT_TOKENS_ENABLED: flag, BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.logs = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (v) => { child.logs = (child.logs + v).slice(-3000); });
  return child;
}
async function ready(base, child) {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* henüz açılmadı */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`sunucu açılmadı\n${child.logs}`);
}
const call = (base) => async (path, { method = "GET", bearer, body, headers = {} } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const onBase = "http://127.0.0.1:15861/api";
const offBase = "http://127.0.0.1:15862/api";
const internalModeBase = "http://127.0.0.1:15863/api";
const on = start(15861, "true");
const off = start(15862, "false");
const internal = start(15863, "true", { INTERNAL_MODE: "true" });
const userIds = [];
const testPassword = `pw-${crypto.randomUUID()}`;
const testHash = bcrypt.hashSync(testPassword, 4);
try {
  await Promise.all([ready(onBase, on), ready(offBase, off), ready(internalModeBase, internal)]);
  const api = call(onBase);
  const apiOff = call(offBase);
  const apiInternal = call(internalModeBase);
  const mk = async (role) => {
    const [row] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`pat-${crypto.randomUUID()}@example.test`}, ${testHash}, ${role}, 'ACTIVE', true) RETURNING id, email`;
    userIds.push(row.id);
    return { ...row, jwt: issueToken({ id: row.id, email: row.email, role }).token };
  };
  // Oluşturma yeniden doğrulama ister (tek kullanımlık, yola bağlı X-Account-Reauth).
  const mint = async (user, body, { reauth = true, client = api } = {}) => {
    let headers = {};
    if (reauth) {
      const grant = await client("/account/reauth", { method: "POST", bearer: user.jwt,
        body: { password: testPassword, method: "POST", path: "/me/access-tokens" } });
      assert.equal(grant.status, 200, JSON.stringify(grant.body));
      headers = { "X-Account-Reauth": grant.body.token };
    }
    return client("/me/access-tokens", { method: "POST", bearer: user.jwt, body, headers });
  };
  const alice = await mk("user");
  const bob = await mk("user");
  const admin = await mk("admin");
  const internalAdmin = await mk("admin");

  const internalListed = await apiInternal("/me/access-tokens", { bearer: internalAdmin.jwt });
  assert.equal(internalListed.status, 200, JSON.stringify(internalListed.body));
  assert.equal("mfaRequired" in internalListed.body, false);
  const internalNoReauth = await mint(internalAdmin, { name: "no-reauth", scopes: ["read"] }, { reauth: false, client: apiInternal });
  assert.equal(internalNoReauth.status, 401);
  assert.equal(internalNoReauth.body.code, "ACCOUNT_REAUTH_REQUIRED");
  const internalCreated = await mint(internalAdmin, { name: "internal-agent", scopes: ["read"] }, { client: apiInternal });
  assert.equal(internalCreated.status, 201, JSON.stringify(internalCreated.body));
  assert.equal((await apiInternal("/services", { bearer: internalCreated.body.token })).status, 200);

  // Oluşturma: dvp_ anahtarı bir kez; liste gizler; DB'de yalnız özet.
  const created = await mint(alice, { name: "agent", scopes: ["read"], expiresInDays: 30 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dvp = created.body.token;
  assert.match(dvp, /^dvp_[A-Za-z0-9_-]{43}$/);
  assert.equal(created.body.accessToken.tokenPrefix, dvp.slice(0, 12));
  assert.deepEqual(created.body.accessToken.scopes, ["read"]);
  assert.equal(created.body.accessToken.lastUsedAt, null);
  const listed = await api("/me/access-tokens", { bearer: alice.jwt });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.tokens.length, 1);
  assert.equal(JSON.stringify(listed.body).includes(dvp), false, "liste anahtarı göstermemeli");
  assert.equal("token" in listed.body.tokens[0], false);
  const [stored] = await owner`SELECT * FROM personal_access_tokens WHERE id = ${created.body.accessToken.id}`;
  assert.equal(stored.token_hash, crypto.createHash("sha256").update(dvp).digest("hex"));
  assert.equal(JSON.stringify(stored).includes(dvp), false, "düz metin saklanmamalı");
  assert.equal(stored.token_prefix, dvp.slice(0, 12));
  const days = (new Date(stored.expires_at) - new Date(stored.created_at)) / 86400000;
  assert.ok(Math.abs(days - 30) < 0.01);

  // Doğrulama hataları
  const noReauth = await mint(alice, { name: "x", scopes: ["read"] }, { reauth: false });
  assert.equal(noReauth.status, 401); assert.equal(noReauth.body.code, "ACCOUNT_REAUTH_REQUIRED");
  const bad = (body) => mint(alice, body);
  assert.equal((await bad({ name: "", scopes: ["read"] })).body.code, "INVALID_NAME");
  assert.equal((await bad({ name: "x", scopes: ["deploy"] })).body.code, "INVALID_SCOPES");
  assert.equal((await bad({ name: "x", scopes: ["read"], expiresInDays: 5 })).body.code, "INVALID_EXPIRY");
  assert.equal((await api("/me/access-tokens", { method: "POST", body: { name: "x", scopes: ["read"] } })).status, 401);

  // İzinli GET (read kapsamı) çalışır, kullanıcı doğru, last_used_at güncellenir
  const services = await api("/services", { bearer: dvp });
  assert.equal(services.status, 200, JSON.stringify(services.body));
  assert.equal((await api("/deployments/status", { bearer: dvp })).status, 200);
  assert.equal((await api("/deployments/capabilities", { bearer: dvp })).status, 200);
  for (let i = 0; i < 20; i++) {
    const [{ last_used_at: used }] = await owner`SELECT last_used_at FROM personal_access_tokens WHERE id = ${stored.id}`;
    if (used) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok((await owner`SELECT last_used_at FROM personal_access_tokens WHERE id = ${stored.id}`)[0].last_used_at);

  // Yeniden doğrulama korumalı rotalar PAT için geçer (ACCOUNT_REAUTH_REQUIRED dönmez; hedef yoksa 404)
  const full = await mint(alice, { name: "full", scopes: ["read", "deploy", "env"] });
  assert.equal(full.status, 201);
  const [svc] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency,
    cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${alice.id}, 'container-basic', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 1) RETURNING id`;
  const [dep] = await owner`INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
    VALUES (${svc.id}, ${alice.id}, 'pat-test', 'https://github.com/example/pat-test', ${`pat-${crypto.randomUUID()}`}, 'STOPPED') RETURNING id`;
  const ghost = dep.id;
  for (const path of [`/deployments/${ghost}/builds/${ghost}`, `/deployments/${ghost}/logs`, `/deployments/${ghost}/envs`]) {
    const r = await api(path, { bearer: full.body.token });
    assert.notEqual(r.body?.code, "ACCOUNT_REAUTH_REQUIRED", path);
    assert.notEqual(r.status, 401, path);
    // Aynı rota JWT ile hâlâ yeniden doğrulama ister
    assert.equal((await api(path, { bearer: alice.jwt })).body?.code, "ACCOUNT_REAUTH_REQUIRED", path);
  }
  // Proje oluşturma + alan adı: PAT'e açık ama deploy kapsamı + her zaman onay; hizmet satın alma kapalı
  const [svcB] = await owner`INSERT INTO services (user_id, plan_id, label, status, billing_cycle, unit_price, currency,
    cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${alice.id}, 'container-basic', 'Pat Roomy', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 2) RETURNING id`;
  const cBody = { repoUrl: "https://github.com/example/pat-new", source: "gitea", branch: "main" };
  const patCreate = await api(`/services/${svcB.id}/deployments`, { method: "POST", bearer: full.body.token, body: cBody });
  assert.equal(patCreate.status, 403, JSON.stringify(patCreate.body)); assert.equal(patCreate.body.code, "APPROVAL_REQUIRED");
  assert.equal(patCreate.body.action.kind, "create_project"); assert.equal(patCreate.body.action.projectName, "Pat Roomy");
  assert.equal((await owner`SELECT token_kind FROM agent_approvals WHERE id = ${patCreate.body.approvalId}`)[0].token_kind, "pat");
  const readCreate = await api(`/services/${svcB.id}/deployments`, { method: "POST", bearer: dvp, body: cBody });
  assert.equal(readCreate.body.code, "PAT_SCOPE_MISSING"); assert.equal(readCreate.body.scope, "deploy");
  assert.equal((await api(`/services/${svcB.id}/deployments`, { method: "POST", bearer: full.body.token, body: { ...cBody, envVars: [{ key: "A", value: "b" }] } })).body.code, "PAT_FIELD_NOT_ALLOWED");
  assert.equal((await api(`/services/${svc.id}/deployments`, { method: "POST", bearer: full.body.token, body: cBody })).body.code, "QUOTA_EXCEEDED");
  const domainRoute = `/deployments/${dep.id}/domain`;
  assert.equal((await api(domainRoute, { method: "DELETE", bearer: full.body.token })).body.code, "CUSTOM_DOMAIN_NOT_CONNECTED");
  assert.equal((await api(domainRoute, { method: "DELETE", bearer: dvp })).body.code, "PAT_SCOPE_MISSING");
  assert.equal((await api(domainRoute, { method: "PATCH", bearer: full.body.token, body: { domain: "bad domain" } })).body.code, "CUSTOM_DOMAIN_INVALID");
  assert.notEqual((await api(`${domainRoute}/verification`, { method: "POST", bearer: dvp, body: { domain: "app.example.com" } })).body.code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal((await api(`${domainRoute}/verification`, { method: "POST", bearer: dvp, body: { domain: "app.example.com" } })).body.code, "PAT_SCOPE_MISSING");
  for (const path of ["/github/repositories", "/gitlab/repositories"]) assert.notEqual((await api(path, { bearer: dvp })).body?.code, "PAT_ROUTE_NOT_ALLOWED", path);
  assert.equal((await api("/account-domains", { method: "POST", bearer: full.body.token, body: { domain: "example.com" } })).body.code, "PAT_ROUTE_NOT_ALLOWED");
  assert.equal((await api(`/me/access-tokens/${full.body.accessToken.id}`, { method: "DELETE", bearer: alice.jwt })).status, 204);

  // Kapsam eksik / izin dışı rota
  const noScope = await api(`/deployments/${crypto.randomUUID()}/deploy`, { method: "POST", bearer: dvp });
  assert.equal(noScope.status, 403); assert.equal(noScope.body.code, "PAT_SCOPE_MISSING"); assert.equal(noScope.body.scope, "deploy");
  const envScope = await api(`/deployments/${crypto.randomUUID()}/envs`, { bearer: dvp });
  assert.equal(envScope.body.code, "PAT_SCOPE_MISSING");
  for (const [path, method] of [["/me", "PATCH"], ["/me", "GET"], ["/admin/users", "GET"],
    ["/services", "POST"], ["/me/access-tokens", "GET"], ["/me/access-tokens", "POST"], [`/me/access-tokens/${stored.id}`, "DELETE"],
    [`/services/${crypto.randomUUID()}`, "DELETE"]]) {
    const r = await api(path, { method, bearer: dvp, body: method === "GET" || method === "DELETE" ? undefined : { name: "x", scopes: ["read"] } });
    assert.equal(r.status, 403, `${method} ${path}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, "PAT_ROUTE_NOT_ALLOWED", `${method} ${path}`);
  }

  // Mobil yönetici ucu kendi şemasını kullanır; PAT orada hiç kabul edilmez
  assert.equal((await api("/mobile/admin/dashboard", { bearer: dvp })).status, 401);

  // Yönetici hesabının PAT'i: yönetici ucuna erişemez
  // Normal kipte yönetici hesap MFA yoksa anahtar alamaz; MFA varsa KENDİ projeleri için alabilir
  const adminTok = await mint(admin, { name: "admin-agent", scopes: ["read", "deploy", "env"] });
  assert.equal(adminTok.status, 403); assert.equal(adminTok.body.code, "ADMIN_MFA_REQUIRED");
  assert.equal((await api("/me/access-tokens", { bearer: admin.jwt })).body.mfaRequired, true);
  assert.equal("mfaRequired" in (await api("/me/access-tokens", { bearer: alice.jwt })).body, false);
  await owner`INSERT INTO user_mfa (user_id, totp_secret, enabled_at) VALUES (${admin.id}, 'test-only', now())`;
  assert.equal("mfaRequired" in (await api("/me/access-tokens", { bearer: admin.jwt })).body, false);
  const adminPat = `dvp_${crypto.randomBytes(32).toString("base64url")}`;
  await owner`INSERT INTO personal_access_tokens (user_id, name, token_prefix, token_hash, scopes, expires_at)
    VALUES (${admin.id}, 'admin-agent', ${adminPat.slice(0, 12)}, ${crypto.createHash("sha256").update(adminPat).digest("hex")},
            ${["read", "deploy", "env"]}, now() + interval '1 day')`;
  // Admin PAT: yönetici ucu yok; yalnız KENDİ projelerini listeler; başkasının kaynağı 404
  assert.equal((await api("/admin/users", { bearer: adminPat })).body.code, "PAT_ROUTE_NOT_ALLOWED");
  const [aSvc] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency,
    cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${admin.id}, 'container-basic', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 1) RETURNING id`;
  const [aDep] = await owner`INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
    VALUES (${aSvc.id}, ${admin.id}, 'admin-own', 'https://github.com/example/admin-own', ${`pat-${crypto.randomUUID()}`}, 'STOPPED') RETURNING id`;
  const adminServices = (await api("/services", { bearer: adminPat })).body.services;
  assert.deepEqual(adminServices.map((x) => x.id), [aSvc.id], "admin PAT yalnız kendi hizmetlerini görmeli");
  assert.deepEqual((await api("/deployments", { bearer: adminPat })).body.deployments.map((x) => x.id), [aDep.id]);
  assert.equal((await api(`/services/${svc.id}`, { bearer: adminPat })).status, 404);
  for (const path of [`/deployments/${dep.id}`, `/deployments/${dep.id}/logs`, `/deployments/${dep.id}/builds`, `/deployments/${dep.id}/envs`]) {
    const r = await api(path, { bearer: adminPat });
    assert.ok([403, 404].includes(r.status), `${path}: ${r.status}`);
  }
  assert.equal((await api(`/deployments/${dep.id}/deploy`, { method: "POST", bearer: adminPat })).status, 404);
  assert.notEqual((await api(`/deployments/${aDep.id}`, { bearer: adminPat })).status, 404, "kendi kaynağı bulunmalı");
  assert.notEqual((await api(`/deployments/${aDep.id}`, { bearer: adminPat })).body?.code, "ADMIN_UNLOCK_REQUIRED");
  // PAT'siz admin JWT ise aynı kaynakta kilit ister (ayrıcalıklı kilit yalnız PAT'te atlanır)
  assert.equal((await api(`/deployments/${aDep.id}`, { bearer: admin.jwt })).body?.code, "ADMIN_UNLOCK_REQUIRED");
  // MFA sonradan kapanırsa (admin olmayan iken kapatılıp admin yapılan hesap) anahtar geçersiz
  const dave = await mk("user");
  await owner`INSERT INTO user_mfa (user_id, totp_secret, enabled_at) VALUES (${dave.id}, 'test-only', now())`;
  const davePat = `dvp_${crypto.randomBytes(32).toString("base64url")}`;
  await owner`INSERT INTO personal_access_tokens (user_id, name, token_prefix, token_hash, scopes, expires_at)
    VALUES (${dave.id}, 'd', ${davePat.slice(0, 12)}, ${crypto.createHash("sha256").update(davePat).digest("hex")}, ${["read"]}, now() + interval '1 day')`;
  await owner`UPDATE users SET role = 'admin' WHERE id = ${dave.id}`;
  assert.equal((await api("/services", { bearer: davePat })).status, 200, "MFA'lı admin PAT çalışmalı");
  await owner`UPDATE users SET role = 'user' WHERE id = ${dave.id}`;
  await owner`UPDATE user_mfa SET enabled_at = NULL WHERE user_id = ${dave.id}`;
  await owner`UPDATE users SET role = 'admin' WHERE id = ${dave.id}`;
  const noMfa = await api("/services", { bearer: davePat });
  assert.equal(noMfa.status, 401); assert.equal(noMfa.body.code, "PAT_INVALID");
  await owner`UPDATE users SET role = 'user' WHERE id = ${dave.id}`;

  // İzolasyon: başka kullanıcı listeyi göremez, iptal edemez
  assert.equal((await api("/me/access-tokens", { bearer: bob.jwt })).body.tokens.length, 0);
  assert.equal((await api(`/me/access-tokens/${stored.id}`, { method: "DELETE", bearer: bob.jwt })).status, 404);

  // İptal -> PAT_INVALID
  const second = await mint(alice, { name: "two", scopes: ["read", "deploy"] });
  assert.equal((await api("/services", { bearer: second.body.token })).status, 200);
  assert.equal((await api(`/me/access-tokens/${second.body.accessToken.id}`, { method: "DELETE", bearer: alice.jwt })).status, 204);
  const revoked = await api("/services", { bearer: second.body.token });
  assert.equal(revoked.status, 401); assert.equal(revoked.body.code, "PAT_INVALID");
  assert.equal((await api(`/me/access-tokens/${second.body.accessToken.id}`, { method: "DELETE", bearer: alice.jwt })).status, 404);
  assert.equal((await api("/me/access-tokens", { bearer: alice.jwt })).body.tokens.length, 1);

  // Süresi dolmuş -> PAT_INVALID, listede yok
  await owner`UPDATE personal_access_tokens SET expires_at = now() - interval '1 minute' WHERE id = ${stored.id}`;
  const expired = await api("/services", { bearer: dvp });
  assert.equal(expired.status, 401); assert.equal(expired.body.code, "PAT_INVALID"); assert.deepEqual(expired.body, revoked.body);
  assert.equal((await api("/me/access-tokens", { bearer: alice.jwt })).body.tokens.length, 0);
  assert.equal((await api("/services", { bearer: `dvp_${"A".repeat(43)}` })).body.code, "PAT_INVALID");

  // Kullanıcı askıya alınırsa anahtar çalışmaz
  const susp = await mint(bob, { name: "s", scopes: ["read"] });
  assert.equal((await api("/services", { bearer: susp.body.token })).status, 200);
  await owner`UPDATE users SET status = 'SUSPENDED' WHERE id = ${bob.id}`;
  assert.equal((await api("/services", { bearer: susp.body.token })).body.code, "PAT_INVALID");

  // Etkin anahtar sınırı: 10
  const carol = await mk("user");
  for (let i = 0; i < 10; i++) {
    const t = `dvp_${crypto.randomBytes(32).toString("base64url")}`;
    await owner`INSERT INTO personal_access_tokens (user_id, name, token_prefix, token_hash, scopes, expires_at)
      VALUES (${carol.id}, ${`t${i}`}, ${t.slice(0, 12)}, ${crypto.createHash("sha256").update(t).digest("hex")}, ${["read"]}, now() + interval '1 day')`;
  }
  const limit = await mint(carol, { name: "t10", scopes: ["read"] });
  assert.equal(limit.status, 409); assert.equal(limit.body.code, "TOKEN_LIMIT");

  // Uygulama rolü başka kullanıcının satırını okuyamaz/değiştiremez, özet sütununu değiştiremez
  await assert.rejects(sqlApp`UPDATE personal_access_tokens SET token_hash = 'x'`);
  assert.equal((await sqlApp`SELECT id FROM personal_access_tokens`).length, 0, "bağlamsız hosting_app satır görmemeli");

  // Internal kipi: anahtar, sahibine service_collaborators ile paylaşılan hizmetleri oturum gibi görür;
  // normal kipte aynı anahtar yalnız KENDİ kaynaklarını görür; yabancı anahtar iki kipte de 404.
  {
    const own = await mk("user"), collab = await mk("user"), stranger = await mk("user");
    const [shSvc] = await owner`INSERT INTO services (user_id, plan_id, label, status, billing_cycle, unit_price, currency,
      cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${own.id}, 'container-basic', 'Shared Svc', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 2) RETURNING id`;
    const [shDep] = await owner`INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
      VALUES (${shSvc.id}, ${own.id}, 'shared-dep', 'https://github.com/example/shared', ${`pat-${crypto.randomUUID()}`}, 'STOPPED') RETURNING id`;
    await owner`INSERT INTO service_collaborators(service_id, user_id, granted_by) VALUES (${shSvc.id}, ${collab.id}, ${own.id})`;
    const mintIn = async (client, user, scopes) => {
      const r = await mint(user, { name: "shared", scopes }, { client });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body.token;
    };
    const eFull = await mintIn(apiInternal, collab, ["read", "deploy", "env"]);
    const eRead = await mintIn(apiInternal, collab, ["read"]);
    const eStranger = await mintIn(apiInternal, stranger, ["read", "deploy", "env"]);
    const hFull = await mintIn(api, collab, ["read", "deploy", "env"]);
    const hStranger = await mintIn(api, stranger, ["read", "deploy", "env"]);
    // Internal: liste, ayrıntı ve dağıtımlar paylaşılan hizmeti içerir
    const eList = await apiInternal("/services", { bearer: eFull });
    assert.equal(eList.status, 200); assert.ok(eList.body.services.some((x) => x.id === shSvc.id), "Internal PAT paylaşılan hizmeti listelemeli");
    assert.equal((await apiInternal(`/services/${shSvc.id}`, { bearer: eFull })).status, 200);
    const eDetail = await apiInternal(`/services/${shSvc.id}`, { bearer: eFull });
    assert.ok(eDetail.body.deployments.some((d) => d.id === shDep.id));
    assert.equal("coolify_app_uuid" in eDetail.body.deployments[0], false);
    const eDeps = await apiInternal("/deployments", { bearer: eFull });
    assert.ok(eDeps.body.deployments.some((d) => d.id === shDep.id), "Internal PAT paylaşılan dağıtımı listelemeli");
    assert.equal((await apiInternal(`/deployments/${shDep.id}/envs`, { bearer: eFull })).status !== 404, true);
    assert.notEqual((await apiInternal(`/deployments/${shDep.id}/envs`, { bearer: eFull })).body?.code, "RESOURCE_NOT_FOUND");
    assert.notEqual((await apiInternal(`/deployments/${shDep.id}/deploy`, { method: "POST", bearer: eFull })).status, 404);
    // Kapsam sınırları korunur
    assert.equal((await apiInternal(`/deployments/${shDep.id}/envs`, { bearer: eRead })).body.code, "PAT_SCOPE_MISSING");
    const eNoDeploy = await apiInternal(`/deployments/${shDep.id}/deploy`, { method: "POST", bearer: eRead });
    assert.equal(eNoDeploy.status, 403); assert.equal(eNoDeploy.body.code, "PAT_SCOPE_MISSING");
    // Collaborator olmayan: Internal kipinde de 404 ve listede yok
    assert.equal((await apiInternal(`/services/${shSvc.id}`, { bearer: eStranger })).status, 404);
    assert.equal((await apiInternal(`/deployments/${shDep.id}/envs`, { bearer: eStranger })).status, 404);
    assert.equal((await apiInternal(`/deployments/${shDep.id}/deploy`, { method: "POST", bearer: eStranger })).status, 404);
    assert.equal((await apiInternal("/services", { bearer: eStranger })).body.services.some((x) => x.id === shSvc.id), false);
    assert.equal((await apiInternal("/deployments", { bearer: eStranger })).body.deployments.some((d) => d.id === shDep.id), false);
    // Normal kip: collaborator'ın anahtarı paylaşılanı HÂLÂ görmez
    assert.equal((await api("/services", { bearer: hFull })).body.services.some((x) => x.id === shSvc.id), false);
    assert.equal((await api("/deployments", { bearer: hFull })).body.deployments.some((d) => d.id === shDep.id), false);
    assert.equal((await api(`/services/${shSvc.id}`, { bearer: hFull })).status, 404);
    assert.equal((await api(`/deployments/${shDep.id}/envs`, { bearer: hFull })).status, 404);
    assert.equal((await api(`/services/${shSvc.id}`, { bearer: hStranger })).status, 404);
    // Aynı collaborator oturumu (JWT) normal kipte paylaşılanı görür
    assert.equal((await api(`/services/${shSvc.id}`, { bearer: collab.jwt })).status, 200);
  }

  // Bayrak kapalı: yönetim 404, dvp_ taşıyıcı PAT_DISABLED
  assert.equal((await apiOff("/me/access-tokens", { bearer: alice.jwt })).status, 404);
  assert.equal((await mint(alice, { name: "x", scopes: ["read"] }, { reauth: false, client: apiOff })).status, 404);
  assert.equal((await apiOff(`/me/access-tokens/${stored.id}`, { method: "DELETE", bearer: alice.jwt })).status, 404);
  const disabled = await apiOff("/services", { bearer: dvp });
  assert.equal(disabled.status, 401); assert.equal(disabled.body.code, "PAT_DISABLED");
  assert.equal((await apiOff("/services", { bearer: alice.jwt })).status, 200, "JWT yolu bayraktan etkilenmemeli");
  assert.equal((await apiOff("/me/access-tokens", { bearer: dvp })).body.code, "PAT_DISABLED");

  // JWT davranışı: geçersiz jeton hâlâ NO_SESSION
  assert.equal((await api("/services", { bearer: "bad.token" })).body.code, "NO_SESSION");
  console.log("✓ PAT HTTP: oluşturma/liste/özet, kapsam, izin listesi, iptal, süre, bayrak ve izolasyon");
} finally {
  on.kill(); off.kill(); internal.kill();
  // admin hesabın MFA satırı koruma tetikleyicisi nedeniyle yalnız rol düşürülünce silinebilir
  if (userIds.length) await owner`UPDATE users SET role = 'user' WHERE id = ANY(${userIds})`;
  if (userIds.length) await owner`DELETE FROM user_mfa WHERE user_id = ANY(${userIds})`;
  if (userIds.length) await owner`DELETE FROM service_collaboration_audit WHERE actor_user_id = ANY(${userIds}) OR owner_user_id = ANY(${userIds})`;
  if (userIds.length) await owner`DELETE FROM service_collaborators WHERE granted_by = ANY(${userIds}) OR user_id = ANY(${userIds})`;
  if (userIds.length) await owner`DELETE FROM users WHERE id = ANY(${userIds})`;
  await owner.end(); await sqlApp.end(); redis.disconnect?.();
}

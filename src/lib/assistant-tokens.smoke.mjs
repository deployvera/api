import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";

process.env.SESSION_SECRET = "assistant-token-smoke-secret-long-enough";

const tokens = await import("./assistant-tokens.js");
const { issueToken, requireAuth } = await import("./session.js");
const { makeAssistantTokenRouter } = await import("./assistant-token-routes.js");

const {
  generateToken, hashToken, isAssistantTokenShape, parseCreateInput, evaluateTokenRecord,
  makeAssistantTokenStore, makeRequireAssistantToken, AssistantTokenError, TOUCH_INTERVAL_MS,
} = tokens;

const silent = { error() {} };
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-11-11T12:00:00Z");

async function serve(app, run) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------------------------------------------------------- biçim / özet
{
  const { token, hash, prefix } = generateToken();
  assert.match(token, /^dvra_[A-Za-z0-9_-]{43}$/, "dvra_ + 32 bayt base64url");
  assert.equal(hash, crypto.createHash("sha256").update(token).digest("hex"));
  assert.equal(hash, hashToken(token));
  assert.equal(prefix, token.slice(0, 10));
  assert.notEqual(generateToken().token, token, "her jeton rastgele");
  assert.equal(isAssistantTokenShape(token), true);
  for (const bad of ["", "dvra_short", `${token}x`, token.replace("dvra_", "xvra_"), "a.b.c", null, undefined, 42]) {
    assert.equal(isAssistantTokenShape(bad), false, String(bad));
  }
}

// ------------------------------------------------------------ gövde doğrulama
{
  const ok = parseCreateInput({ name: "  Veyra  ", deploymentIds: [DEPLOYMENT_ID, DEPLOYMENT_ID.toUpperCase()] });
  assert.deepEqual(ok, { name: "Veyra", deploymentIds: [DEPLOYMENT_ID], expiresInDays: 30, allowLogs: false }, "varsayılan 30 gün, günlük kapalı, tekilleştirme");
  assert.equal(parseCreateInput({ name: "a", deploymentIds: [DEPLOYMENT_ID], allowLogs: true }).allowLogs, true);
  for (const bad of ["true", 1, null, "yes"]) {
    assert.throws(() => parseCreateInput({ name: "a", deploymentIds: [DEPLOYMENT_ID], allowLogs: bad }), (e) => e.code === "ASSISTANT_TOKEN_ALLOW_LOGS_INVALID");
  }
  assert.equal(parseCreateInput({ name: "a", deploymentIds: [DEPLOYMENT_ID], expiresInDays: 90 }).expiresInDays, 90);

  const rejects = (body, code) => assert.throws(() => parseCreateInput(body), (e) => e instanceof AssistantTokenError && e.code === code);
  rejects(null, "ASSISTANT_TOKEN_NAME_INVALID");
  rejects({ name: "", deploymentIds: [DEPLOYMENT_ID] }, "ASSISTANT_TOKEN_NAME_INVALID");
  rejects({ name: "x".repeat(81), deploymentIds: [DEPLOYMENT_ID] }, "ASSISTANT_TOKEN_NAME_INVALID");
  rejects({ name: "a\u0000b", deploymentIds: [DEPLOYMENT_ID] }, "ASSISTANT_TOKEN_NAME_INVALID");
  rejects({ name: "a", deploymentIds: [] }, "ASSISTANT_TOKEN_DEPLOYMENTS_INVALID");
  rejects({ name: "a", deploymentIds: "x" }, "ASSISTANT_TOKEN_DEPLOYMENTS_INVALID");
  rejects({ name: "a", deploymentIds: ["not-a-uuid"] }, "ASSISTANT_TOKEN_DEPLOYMENTS_INVALID");
  rejects({ name: "a", deploymentIds: Array.from({ length: 21 }, () => crypto.randomUUID()) }, "ASSISTANT_TOKEN_DEPLOYMENTS_INVALID");
  for (const days of [0, -1, 91, 1.5, "30", null]) {
    rejects({ name: "a", deploymentIds: [DEPLOYMENT_ID], expiresInDays: days }, "ASSISTANT_TOKEN_EXPIRY_INVALID");
  }
}

// ------------------------------------------------------------ süre / iptal / hesap
{
  const record = (over = {}) => ({
    token_id: "t1", user_id: USER_ID, expires_at: new Date(NOW + 1000), revoked_at: null,
    last_used_at: null, user_status: "ACTIVE", user_role: "user", allow_logs: false, deployment_ids: [DEPLOYMENT_ID], ...over,
  });
  const code = (over) => evaluateTokenRecord(record(over), NOW).code;

  const good = evaluateTokenRecord(record(), NOW);
  assert.equal(good.ok, true);
  assert.equal(good.principal.userId, USER_ID);
  assert.equal(good.principal.deploymentIds.has(DEPLOYMENT_ID), true);
  assert.equal(good.principal.allowLogs, false, "günlük varsayılan kapalı");
  assert.equal(evaluateTokenRecord(record({ allow_logs: true }), NOW).principal.allowLogs, true);
  assert.equal(evaluateTokenRecord(record({ allow_logs: undefined }), NOW).principal.allowLogs, false);

  assert.equal(evaluateTokenRecord(null, NOW).code, "ASSISTANT_TOKEN_INVALID");
  assert.equal(code({ expires_at: new Date(NOW) }), "ASSISTANT_TOKEN_EXPIRED", "bitiş anı dahil süresi dolmuş");
  assert.equal(code({ expires_at: new Date(NOW - 1) }), "ASSISTANT_TOKEN_EXPIRED");
  assert.equal(code({ revoked_at: new Date(NOW - 5000) }), "ASSISTANT_TOKEN_REVOKED");
  assert.equal(code({ revoked_at: new Date(NOW - 5000), expires_at: new Date(NOW - 1) }), "ASSISTANT_TOKEN_REVOKED");
  for (const status of ["SUSPENDED", "BANNED", "DELETED", "PENDING_VERIFICATION", null]) {
    assert.equal(code({ user_status: status }), "ASSISTANT_ACCOUNT_INACTIVE", String(status));
  }
  assert.equal(code({ user_role: "admin" }), "ASSISTANT_ACCOUNT_INACTIVE", "yönetici hesabı jetonu çalışmaz");
  assert.equal(good.principal.scope, "user");

  // Platform jetonu (migration 197): yalnız etkin yöneticide geçer, günlük yetkisi her zaman kapalıdır.
  const platform = evaluateTokenRecord(record({ scope: "platform", user_role: "admin", allow_logs: true, deployment_ids: [] }), NOW);
  assert.equal(platform.ok, true);
  assert.equal(platform.principal.scope, "platform");
  assert.equal(platform.principal.allowLogs, false, "platform jetonu günlük okuyamaz");
  assert.equal(code({ scope: "platform", user_role: "user" }), "ASSISTANT_ACCOUNT_INACTIVE", "yöneticilikten düşen hesabın platform jetonu ölür");
  assert.equal(code({ scope: "platform", user_role: "admin", user_status: "SUSPENDED" }), "ASSISTANT_ACCOUNT_INACTIVE");
  assert.equal(code({ scope: "platform", user_role: "admin", revoked_at: new Date(NOW - 1) }), "ASSISTANT_TOKEN_REVOKED");
  assert.equal(code({ scope: "platform", user_role: "admin", expires_at: new Date(NOW - 1) }), "ASSISTANT_TOKEN_EXPIRED");
}

// Platform jetonu oluşturma: yalnız withUser bağlamında, düz metin yalnız çağırana döner.
{
  const calls = [];
  const store = makeAssistantTokenStore({
    sql: () => { throw new Error("sql doğrudan kullanılmamalı"); },
    withUser: async (userId, fn) => fn((strings, ...values) => {
      calls.push({ userId, text: strings.join("?"), values });
      return [{ out_id: "pt1", out_created_at: new Date(NOW), out_expires_at: new Date(NOW + 1000) }];
    }),
  });
  const { token, record } = await store.createPlatform(USER_ID, { name: "veyra-platform", expiresInDays: 90 });
  assert.match(token, /^dvra_[A-Za-z0-9_-]{43}$/);
  assert.match(calls[0].text, /assistant_token_create_platform/);
  assert.equal(calls[0].userId, USER_ID);
  assert.ok(!calls[0].values.includes(token), "düz metin veritabanına gitmez");
  assert.ok(calls[0].values.includes(hashToken(token)));
  assert.equal(record.scope, "platform");
  assert.equal(record.allowLogs, false);
  assert.deepEqual(record.deploymentIds, []);

  const refused = makeAssistantTokenStore({ sql: () => {}, withUser: async () => { throw Object.assign(new Error("ASSISTANT_TOKEN_ADMIN_REQUIRED"), { code: "P0001" }); } });
  await assert.rejects(refused.createPlatform(USER_ID, { name: "x", expiresInDays: 1 }), (error) => error.status === 403 && error.code === "ASSISTANT_TOKEN_ADMIN_REQUIRED");
}

{
  // Göç dosyası: yönetici kapısı, günlüksüz kısıt, hash-only ve sır alanı yok.
  const { readFileSync } = await import("node:fs");
  const sqlText = readFileSync(new URL("../../db/197_veyra_platform_token.sql", import.meta.url), "utf8");
  assert.match(sqlText, /actor_role <> 'admin'[\s\S]*ASSISTANT_TOKEN_ADMIN_REQUIRED/);
  assert.match(sqlText, /CHECK \(scope <> 'platform' OR \(allow_logs = false AND NOT internal\)\)/);
  assert.match(sqlText, /auth_user_role\(actor\) = 'admin'/);
  const projection = sqlText.split("jsonb_build_object(")[1].split(") AS j")[0];
  assert.doesNotMatch(projection, /repo_secret|webhook|password|env|token/i, "proje projeksiyonu sır taşımaz");
}

// ------------------------------------------- asistan ara katmanı (sahte depo ile)
function fakeStore(records) {
  const calls = { authenticate: [], touch: [] };
  return {
    calls,
    async authenticate(hash) { calls.authenticate.push(hash); return records.get(hash) ?? null; },
    async touch(id) { calls.touch.push(id); },
  };
}

{
  const live = generateToken();
  const expired = generateToken();
  const revoked = generateToken();
  const base = {
    user_id: USER_ID, last_used_at: null, user_status: "ACTIVE", user_role: "user", revoked_at: null,
    deployment_ids: [DEPLOYMENT_ID],
  };
  const records = new Map([
    [live.hash, { ...base, token_id: "live", expires_at: new Date(NOW + 3_600_000) }],
    [expired.hash, { ...base, token_id: "expired", expires_at: new Date(NOW - 1) }],
    [revoked.hash, { ...base, token_id: "revoked", expires_at: new Date(NOW + 60_000), revoked_at: new Date(NOW - 1) }],
  ]);
  const store = fakeStore(records);
  let clock = NOW;
  const middleware = makeRequireAssistantToken({ store, now: () => clock, logger: silent });
  const app = express();
  app.get("/probe", middleware, (req, res) => res.json({ assistant: req.assistant.tokenId, hasUser: req.user !== undefined }));

  await serve(app, async (base) => {
    const get = (headers = {}) => fetch(`${base}/probe`, { headers });
    const body = async (response) => ({ status: response.status, json: await response.json() });

    assert.deepEqual(await body(await get()), { status: 401, json: { status: "Unauthorized", code: "ASSISTANT_TOKEN_REQUIRED" } });
    assert.equal((await body(await get({ authorization: `Basic ${live.token}` }))).json.code, "ASSISTANT_TOKEN_REQUIRED");
    assert.equal((await body(await get({ cookie: `token=${live.token}` }))).json.code, "ASSISTANT_TOKEN_REQUIRED", "çerez asla kabul edilmez");

    // Oturum JWT'si: biçimden reddedilir, veritabanına bile gitmez.
    const session = issueToken({ id: USER_ID, email: "u@example.invalid", role: "user" }).token;
    const jwt = await body(await get({ authorization: `Bearer ${session}` }));
    assert.equal(jwt.status, 401);
    assert.equal(jwt.json.code, "ASSISTANT_TOKEN_INVALID");
    assert.equal(store.calls.authenticate.length, 0, "JWT için veritabanı araması yapılmadı");

    const unknown = await body(await get({ authorization: `Bearer ${generateToken().token}` }));
    assert.deepEqual([unknown.status, unknown.json.code], [401, "ASSISTANT_TOKEN_INVALID"]);
    assert.equal((await body(await get({ authorization: `Bearer ${expired.token}` }))).json.code, "ASSISTANT_TOKEN_EXPIRED");
    assert.equal((await body(await get({ authorization: `Bearer ${revoked.token}` }))).json.code, "ASSISTANT_TOKEN_REVOKED");
    assert.deepEqual(store.calls.touch, [], "reddedilen jeton last_used_at yazmaz");

    // Veritabanına yalnız özet gider; düz metin asla.
    assert.ok(store.calls.authenticate.every((value) => /^[0-9a-f]{64}$/.test(value)));
    assert.ok(!store.calls.authenticate.includes(live.token));

    const ok = await body(await get({ authorization: `Bearer ${live.token}` }));
    assert.deepEqual([ok.status, ok.json], [200, { assistant: "live", hasUser: false }], "req.user kurulmaz");
    assert.deepEqual(store.calls.touch, ["live"]);
    await get({ authorization: `Bearer ${live.token}` });
    assert.deepEqual(store.calls.touch, ["live"], "dakikada en çok bir kez yazılır");
    clock += TOUCH_INTERVAL_MS;
    await get({ authorization: `Bearer ${live.token}` });
    assert.deepEqual(store.calls.touch, ["live", "live"]);
  });

  // Depo hatası: kapalı kalır (503), ayrıntı sızmaz.
  const broken = makeRequireAssistantToken({
    store: { authenticate: async () => { throw new Error("password=hunter2 connection refused"); }, touch: async () => {} },
    now: () => NOW, logger: silent,
  });
  const failing = express();
  failing.get("/probe", broken, (_req, res) => res.json({ leaked: true }));
  await serve(failing, async (base) => {
    const response = await fetch(`${base}/probe`, { headers: { authorization: `Bearer ${live.token}` } });
    const text = await response.text();
    assert.equal(response.status, 503);
    assert.ok(!text.includes("hunter2") && !text.includes("leaked"));
  });
}

// ---------------------------- normal oturum ara katmanı dvra_ jetonunu reddeder
{
  let handlerRuns = 0;
  const app = express();
  app.use(express.json());
  for (const [method, path] of [["post", "/api/deployments/x/deploy"], ["delete", "/api/deployments/x"], ["patch", "/api/me"], ["put", "/api/x"], ["post", "/api/assistant-tokens"]]) {
    app[method](path, requireAuth, (_req, res) => { handlerRuns += 1; res.json({ changed: true }); });
  }
  app.get("/api/me", requireAuth, (_req, res) => { handlerRuns += 1; res.json({ ok: true }); });
  app.post("/api/masked", (req, res, next) => requireAuth(req, res, next, () => res.status(404).json({ masked: true })), () => { handlerRuns += 1; });

  await serve(app, async (base) => {
    const { token } = generateToken();
    const shapes = [`Bearer ${token}`, "Bearer dvra_garbage", `Bearer dvra_${"A".repeat(43)}.${"B".repeat(43)}`];
    for (const authorization of shapes) {
      for (const [method, path] of [["POST", "/api/deployments/x/deploy"], ["DELETE", "/api/deployments/x"], ["PATCH", "/api/me"], ["PUT", "/api/x"], ["POST", "/api/assistant-tokens"], ["GET", "/api/me"]]) {
        const response = await fetch(`${base}${path}`, { method, headers: { authorization, "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
        assert.equal(response.status, 401, `${method} ${path}`);
        assert.equal((await response.json()).code, "ASSISTANT_TOKEN_NOT_ACCEPTED");
      }
    }
    const masked = await fetch(`${base}/api/masked`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(masked.status, 404, "özel reddetme davranışı korunur");
    assert.equal(handlerRuns, 0, "hiçbir durum değiştiren işleyici çalışmadı");

    // Gerçek oturum JWT'si hâlâ çalışır (regresyon koruması).
    const session = issueToken({ id: USER_ID, email: "u@example.invalid", role: "user" }).token;
    const ok = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${session}` } });
    assert.equal(ok.status, 200);
  });
}

// ------------------------------------------------ depo (sahte sql / withUser)
{
  const seen = [];
  const makeTx = (rows) => {
    const tx = (strings, ...values) => { seen.push({ text: strings.join("?"), values }); return Promise.resolve(rows.shift() ?? []); };
    return tx;
  };
  let queue = [];
  const withUser = async (userId, fn) => { seen.push({ userId }); return fn(makeTx(queue)); };
  const sql = (strings, ...values) => { seen.push({ text: strings.join("?"), values, direct: true }); return Promise.resolve(queue.shift() ?? []); };
  const store = makeAssistantTokenStore({ sql, withUser });

  queue = [[{ out_id: "tok-1", out_created_at: new Date(NOW), out_expires_at: new Date(NOW + 86_400_000) }]];
  const created = await store.create(USER_ID, { name: "Veyra", deploymentIds: [DEPLOYMENT_ID], expiresInDays: 1, allowLogs: true });
  assert.match(created.token, /^dvra_/);
  const createCall = seen.find((entry) => entry.text?.includes("assistant_token_create"));
  assert.ok(createCall.values.includes(hashToken(created.token)), "özet yazılır");
  assert.ok(createCall.values.includes(true), "allowLogs veritabanına gider");
  assert.equal(created.record.allowLogs, true);
  assert.ok(!createCall.values.includes(created.token), "düz metin veritabanına gitmez");
  assert.equal(seen[0].userId, USER_ID, "oluşturma sahip bağlamında (RLS) çalışır");
  assert.deepEqual(Object.keys(created.record).sort(), ["allowLogs", "createdAt", "deploymentIds", "expiresAt", "id", "lastUsedAt", "name", "prefix", "revokedAt"]);
  assert.ok(!JSON.stringify(created.record).includes(created.token));

  for (const code of ["ASSISTANT_TOKEN_LIMIT", "ASSISTANT_TOKEN_ADMIN_FORBIDDEN", "ASSISTANT_TOKEN_DEPLOYMENT_INVALID"]) {
    const failing = makeAssistantTokenStore({ sql, withUser: async () => { throw Object.assign(new Error(code), { code: "P0001" }); } });
    await assert.rejects(failing.create(USER_ID, { name: "a", deploymentIds: [DEPLOYMENT_ID], expiresInDays: 1 }), (e) => e instanceof AssistantTokenError && e.code === code);
  }
  const unexpected = makeAssistantTokenStore({ sql, withUser: async () => { throw new Error("relation assistant_tokens does not exist"); } });
  await assert.rejects(unexpected.create(USER_ID, { name: "a", deploymentIds: [DEPLOYMENT_ID], expiresInDays: 1 }), (e) => !(e instanceof AssistantTokenError));

  seen.length = 0;
  queue = [[{ id: "tok-1", name: "Veyra", token_prefix: "dvra_abcde", created_at: new Date(NOW), expires_at: new Date(NOW + 1000), last_used_at: null, revoked_at: null, allow_logs: true, deployment_ids: [DEPLOYMENT_ID] }]];
  const listed = await store.list(USER_ID);
  assert.ok(!seen.find((entry) => entry.text)?.text.includes("token_hash"), "liste sorgusu özeti bile seçmez");
  assert.equal(listed[0].prefix, "dvra_abcde");
  assert.equal(listed[0].allowLogs, true, "liste bayrağı gösterir");
  assert.ok(!("token_hash" in listed[0]) && !("token" in listed[0]));

  queue = [[{ revoked: true }]];
  assert.equal(await store.revoke(USER_ID, "tok-1"), true);
  queue = [[{ revoked: false }]];
  assert.equal(await store.revoke(USER_ID, "tok-1"), false);

  // Listede dahili (Veyra ask) jetonlar görünmez; sorgu bunu veritabanında süzer.
  assert.match(seen.find((entry) => entry.text?.includes("FROM assistant_tokens t"))?.text ?? "", /NOT t\.internal/);

  // Dahili jeton: sahip bağlamında (RLS), yalnız özet + kısa TTL veritabanına gider, düz metin yalnız çağırana döner.
  seen.length = 0;
  queue = [[{ out_id: "int-1", out_created_at: new Date(NOW), out_expires_at: new Date(NOW + 30 * 60_000) }]];
  const internal = await store.createInternal(USER_ID, 30);
  assert.match(internal.token, /^dvra_[A-Za-z0-9_-]{43}$/);
  assert.equal(internal.expiresAt, new Date(NOW + 30 * 60_000).toISOString());
  assert.deepEqual(Object.keys(internal).sort(), ["expiresAt", "token"]);
  const internalCall = seen.find((entry) => entry.text?.includes("assistant_token_create_internal"));
  assert.ok(internalCall.values.includes(hashToken(internal.token)) && internalCall.values.includes(30));
  assert.ok(!internalCall.values.includes(internal.token), "düz metin veritabanına gitmez");
  assert.equal(seen[0].userId, USER_ID, "dahili jeton sahip bağlamında üretilir");
  const internalFailing = makeAssistantTokenStore({ sql, withUser: async () => { throw Object.assign(new Error("ASSISTANT_TOKEN_ADMIN_FORBIDDEN"), { code: "P0001" }); } });
  await assert.rejects(internalFailing.createInternal(USER_ID, 30), (e) => e instanceof AssistantTokenError && e.status === 403);

  // Temizlik: kullanıcı bağlamı gerekmez; silinen satır sayısı döner.
  seen.length = 0;
  queue = [[{ purged: 7 }]];
  assert.equal(await store.purgeInternal(), 7);
  assert.ok(seen[0].text.includes("assistant_token_purge_internal") && seen[0].direct);
}

// -------------------------------------------------- yönetim uçları (sahte kapılar)
{
  const events = [];
  const store = {
    async create(userId, input) { events.push(["create", userId, input]); return { token: "dvra_" + "T".repeat(43), record: { id: "tok-1", name: input.name } }; },
    async list(userId) { events.push(["list", userId]); return [{ id: "tok-1" }]; },
    async revoke(userId, id) { events.push(["revoke", userId, id]); return id === "33333333-3333-4333-8333-333333333333"; },
  };
  const session = (req, res, next) => {
    if (req.headers.authorization !== "Bearer session") return res.status(401).json({ code: "NO_SESSION" });
    req.user = { id: USER_ID };
    return next();
  };
  const reauth = (req, res, next) => (req.headers["x-account-reauth"] === "fresh"
    ? next() : res.status(401).json({ code: "ACCOUNT_REAUTH_REQUIRED" }));
  const pass = (_req, _res, next) => next();
  const app = express();
  app.use(express.json());
  const actions = [];
  app.use((req, res, next) => { res.on("finish", () => actions.push(req.activityAction)); next(); });
  app.use("/api/assistant-tokens", makeAssistantTokenRouter({ store, requireAuth: session, requireAccountReauth: reauth, readLimiter: pass, writeLimiter: pass, logger: silent }));

  await serve(app, async (base) => {
    const call = (method, path, headers, body) => fetch(`${base}/api/assistant-tokens${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const valid = { name: "Veyra", deploymentIds: [DEPLOYMENT_ID] };

    assert.equal((await call("POST", "", {}, valid)).status, 401, "oturumsuz");
    assert.equal((await call("POST", "", { authorization: `Bearer ${generateToken().token}` }, valid)).status, 401, "dvra_ jetonu yönetim ucuna giremez");
    assert.equal((await call("POST", "", { authorization: "Bearer session" }, valid)).status, 401, "yeniden doğrulamasız");
    assert.equal((await (await call("POST", "", { authorization: "Bearer session" }, valid)).json()).code, "ACCOUNT_REAUTH_REQUIRED");
    assert.equal((await call("GET", "", {})).status, 401, "liste oturum ister");
    assert.equal((await call("DELETE", "/33333333-3333-4333-8333-333333333333", { authorization: "Bearer session" })).status, 401);
    assert.deepEqual(events, [], "kapılar geçilmeden depo çağrılmadı");

    const headers = { authorization: "Bearer session", "x-account-reauth": "fresh" };
    const bad = await call("POST", "", headers, { name: "", deploymentIds: [] });
    assert.deepEqual([bad.status, (await bad.json()).code], [400, "ASSISTANT_TOKEN_NAME_INVALID"]);

    const created = await call("POST", "", headers, valid);
    const createdBody = await created.json();
    assert.equal(created.status, 201);
    assert.match(createdBody.token, /^dvra_/);
    assert.deepEqual(events.at(-1), ["create", USER_ID, { name: "Veyra", deploymentIds: [DEPLOYMENT_ID], expiresInDays: 30, allowLogs: false }]);

    const withLogs = await call("POST", "", headers, { ...valid, allowLogs: true });
    assert.equal(withLogs.status, 201);
    assert.equal(actions.at(-1), "ASSISTANT_TOKEN_CREATE_WITH_LOGS", "etkinlik kaydı günlük yetkisini yansıtır");
    await call("POST", "", headers, valid);
    assert.equal(actions.at(-1), undefined, "günlüksüz oluşturma varsayılan etkinlik adını kullanır");
    assert.equal((await call("GET", "", { authorization: "Bearer session" })).status, 200, "liste yeniden doğrulama istemez");
    assert.equal((await call("GET", "", { authorization: `Bearer ${generateToken().token}` })).status, 401);
    assert.equal((await call("GET", "", headers)).status, 200);
    assert.equal((await call("DELETE", "/not-a-uuid", headers)).status, 404);
    assert.equal((await call("DELETE", "/44444444-4444-4444-8444-444444444444", headers)).status, 404, "başkasının/yok jeton 404");
    assert.equal((await call("DELETE", "/33333333-3333-4333-8333-333333333333", headers)).status, 200);

    // Beklenmeyen hata: genel kod, ham metin yok.
    const exploding = express();
    exploding.use(express.json());
    exploding.use("/api/assistant-tokens", makeAssistantTokenRouter({
      store: { ...store, create: async () => { throw new Error("pg: password authentication failed"); } },
      requireAuth: session, requireAccountReauth: reauth, readLimiter: pass, writeLimiter: pass, logger: silent,
    }));
    await serve(exploding, async (otherBase) => {
      const response = await fetch(`${otherBase}/api/assistant-tokens`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(valid) });
      const text = await response.text();
      assert.equal(response.status, 500);
      assert.ok(!text.includes("password"));
    });
  });
}

// ------------------- index.js: yeniden doğrulama kapsamı ve bağlama satırları
{
  const { readFileSync } = await import("node:fs");
  const source = appSource;
  const pattern = source.match(/const ACCOUNT_REAUTH_PATH = (\/.*\/);/)[1];
  const reauthPath = new RegExp(pattern.slice(1, -1));
  assert.equal(reauthPath.test("/assistant-tokens"), true, "POST/GET kapsamı");
  assert.equal(reauthPath.test("/assistant-tokens/33333333-3333-4333-8333-333333333333"), true, "DELETE kapsamı");
  assert.equal(reauthPath.test("/assistant-tokens/a/b"), false);
  assert.match(source, /app\.use\("\/api\/assistant\/v1", makeAssistantApi\(/, "asistan API'si yalnız /api/assistant/v1 altında");
  assert.doesNotMatch(source, /router\.(?:get|post|put|patch|delete|use)\(\s*["']\/assistant\/v1/, "oturum router'ına asistan yolu eklenmedi");
}

console.log("assistant-tokens smoke: hash-only storage, expiry/revocation, session/assistant separation and management gates verified");

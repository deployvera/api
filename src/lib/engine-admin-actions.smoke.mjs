// Motor yazma uçları: kapı, kilit açma, onay, işlemler -> sahibin kimliğiyle mevcut işlevler, sır sızmaması. Veritabanısız.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createAdminActionToken, createEngineAdminActionMiddlewares, createResourceResolver, GRANT_TTL_SECONDS } from "./engine-admin-actions.js";

const ok = (name) => console.log(`✓ ${name}`);
const TOKEN = "w".repeat(40);
const ADMIN = "admin-1";
const OWNER = "owner-1";
const DEP = "dep-1";
const UUID = "a".repeat(24);
const SECRET = "cok-gizli-deger-123";
class DeployError extends Error { constructor(code, message) { super(message); this.code = code; } }
class MfaError extends Error { constructor(code) { super(code); this.code = code; } }

function world({ token = TOKEN, env = {}, floorMs = 0, noUnlockUserId } = {}) {
  const w = { now: 0, calls: [], audit: [], logs: [], store: new Map(), hits: new Map(), used: new Set(), role: "admin", mfaOn: true, fail: {}, envs: [], applyMode: "RESTART" };
  const op = (name, result) => async (...args) => {
    w.calls.push([name, ...args]);
    if (w.fail[name]) throw w.fail[name];
    return typeof result === "function" ? result(...args) : result;
  };
  const chains = createEngineAdminActionMiddlewares({
    getToken: token === null ? createAdminActionToken(env, { warn: (m) => w.logs.push(m) }) : () => token,
    noUnlockUserId,
    json: (req, res, next) => next(req.badJson ? new Error("json") : undefined),
    rateLimit: ({ name, max, keyFrom }) => async (req, res, next) => {
      const key = `${name}:${keyFrom(req)}`;
      w.hits.set(key, (w.hits.get(key) ?? 0) + 1);
      return w.hits.get(key) > max ? res.status(429).json({ code: "RATE_LIMITED" }) : next();
    },
    redis: {
      get: async (k) => { const e = w.store.get(k); return e && e.until > w.now ? e.value : null; },
      set: async (k, value, { EX }) => { w.store.set(k, { value, until: w.now + EX }); },
      del: async (k) => { w.store.delete(k); },
    },
    accounts: {
      findByEmail: async (email) => (email === "a@x.test" ? { id: ADMIN } : email === "u@x.test" ? { id: "user-1" } : undefined),
      role: async (id) => (id === ADMIN ? w.role : "user"),
    },
    mfa: {
      getState: async () => ({ enabled: w.mfaOn }),
      verify: async (id, code) => {
        if (w.used.has(code)) throw new MfaError("MFA_REPLAY");
        if (code !== "123456" && code !== "654321") throw new MfaError("MFA_INVALID");
        w.used.add(code);
      },
    },
    resolveResource: async (uuid) => (uuid === UUID ? { deploymentId: DEP, userId: OWNER } : null),
    audit: async (req, action, meta) => { if (w.fail.audit) throw new Error("audit"); w.audit.push({ admin: req.admin.id, action, ...meta }); },
    ops: {
      deploy: op("deploy"), control: op("control"), setAutoDeploy: op("setAutoDeploy"),
      findDeployment: op("findDeployment", { name: "Proje", repo_url: "https://github.com/a/b" }),
      updateDeployment: op("updateDeployment"),
      listEnv: op("listEnv", () => w.envs), removeEnvVar: op("removeEnvVar"),
      setEnvVar: op("setEnvVar", () => ({ applyMode: w.applyMode })),
      applyRuntimeEnvironment: op("applyRuntimeEnvironment"), rollbackBuild: op("rollbackBuild"),
      listRollbackOptions: op("listRollbackOptions", [
        { buildId: "build-now-1", commit: "c1", isCurrent: true, createdAt: "t1" },
        { buildId: "build-old-1", commit: "c0", isCurrent: false, createdAt: "t0" },
      ]),
    },
    floorMs,
    log: { warn: (m) => w.logs.push(String(m)) },
  });
  w.request = async (route, { body, headers = {}, bearer = TOKEN, badJson = false } = {}) => {
    const res = {
      code: 200, headers: {},
      status(c) { this.code = c; return this; }, set(k, v) { this.headers[k] = v; return this; }, type() { return this; },
      json(b) { this.body = b; return this; }, send(b) { this.body = JSON.parse(b); this.raw = b; return this; },
    };
    const req = { headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers }, body, badJson };
    for (const fn of chains[route]) {
      let advanced = false;
      await fn(req, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return { status: res.code, body: res.body, headers: res.headers, raw: res.raw ?? "" };
  };
  w.unlock = (email = "a@x.test", code = "123456") => w.request("unlock", { body: { email, code } });
  w.act = (grant, action, params = {}, uuid = UUID) => w.request("actions", { headers: { "x-admin-grant": grant }, body: { uuid, action, params } });
  return w;
}

// --- kapı
for (const route of ["unlock", "actions"]) {
  for (const [label, w, opts] of [
    ["unset", world({ token: "" }), {}], ["short", world({ token: "kisa" }), { bearer: "kisa" }],
    ["missing", world(), { bearer: null }], ["wrong", world(), { bearer: "x".repeat(40) }],
    ...["x-forwarded-for", "x-forwarded-host", "x-real-ip"].map((h) => [h, world(), { headers: { [h]: "1.2.3.4" } }]),
  ]) {
    const r = await w.request(route, { body: { email: "a@x.test", code: "123456" }, ...opts });
    assert.equal(r.status, 404, `${route} ${label}`);
    assert.equal(w.store.size + w.calls.length, 0);
  }
}
ok("kapı: belirteç yok/kısa/eksik/yanlış, Traefik başlığı -> 404");
{
  const env = { ENGINE_ADMIN_ACTION_TOKEN: TOKEN, ENGINE_OWNER_LOOKUP_TOKEN: TOKEN };
  const w = world({ token: null, env });
  assert.equal((await w.unlock()).status, 404); assert.equal((await w.unlock()).status, 404);
  assert.equal(w.logs.length, 1); assert.ok(!w.logs[0].includes(TOKEN));
  const w2 = world({ token: null, env: { ENGINE_ADMIN_ACTION_TOKEN: TOKEN, ENGINE_OWNER_LOOKUP_TOKEN: "r".repeat(40) } });
  assert.equal((await w2.unlock()).status, 200);
  ok("iki belirteç aynıysa kapalı, tek uyarı, değer yazılmaz");
}

// --- kilitsiz kip (yalnız VPN)
{
  const w = world({ noUnlockUserId: ADMIN });
  assert.equal((await w.act("", "deploy")).status, 200);
  assert.ok(w.audit.length && w.audit.every((row) => row.admin === ADMIN));
  assert.equal((await w.act("x".repeat(43), "deploy")).status, 401, "geçersiz onay kilitsiz kipe düşmez");
  assert.equal((await w.request("actions", { bearer: "x".repeat(40), body: { uuid: UUID, action: "deploy", params: {} } })).status, 404);
  w.role = "user";
  assert.equal((await w.act("", "deploy")).status, 401, "yetkisi alınan yönetici");
  assert.equal((await world({ noUnlockUserId: "user-1" }).act("", "deploy")).status, 401, "yönetici olmayan kimlik");
  ok("kilitsiz kip: onaysız istek tanımlı yönetici adına çalışır, belirteç ve rol yine şart");
}

// --- kilit açma
{
  const w = world();
  const good = await w.unlock();
  assert.equal(good.status, 200); assert.equal(good.headers["Cache-Control"], "no-store");
  assert.ok(Buffer.from(good.body.grant, "base64url").length >= 32);
  assert.ok(Date.parse(good.body.expiresAt) > Date.now() + (GRANT_TTL_SECONDS - 30) * 1000);
  const [[key, entry]] = w.store;
  assert.ok(!key.includes(good.body.grant)); assert.equal(key, `engine-admin:grant:${crypto.createHash("sha256").update(good.body.grant).digest("hex")}`);
  assert.equal(entry.value, ADMIN); assert.equal(entry.until, 600);
  ok("onay: 32 bayt, Redis'te yalnız özet, 10 dk, yöneticiye bağlı");
  const replay = await w.unlock();
  assert.deepEqual([replay.status, replay.body], [401, { error: "INVALID" }]);
  ok("aynı kod ikinci kez -> 401");
}
{
  const cases = [
    { body: { email: "yok@x.test", code: "123456" } }, { body: { email: "u@x.test", code: "123456" } },
    { body: { email: "a@x.test", code: "000000" } }, { body: { email: "a@x.test", code: "abcde-fghij" } },
    { body: { email: "a@x.test", code: "123456", extra: 1 } }, { body: {} }, { body: undefined }, { badJson: true },
  ];
  for (const c of cases) {
    const w = world();
    const r = await w.request("unlock", c);
    assert.deepEqual([r.status, r.body], [401, { error: "INVALID" }], JSON.stringify(c));
    assert.equal(w.store.size, 0);
  }
  const noTotp = world(); noTotp.mfaOn = false;
  assert.deepEqual((await noTotp.unlock()).body, { error: "INVALID" });
  const demoted = world(); demoted.role = null;
  assert.deepEqual((await demoted.unlock()).body, { error: "INVALID" });
  const tooMany = world(); tooMany.used = { has: () => { throw new MfaError("MFA_TOO_MANY"); } };
  assert.deepEqual((await tooMany.unlock()).body, { error: "INVALID" });
  const timed = world({ floorMs: 60 });
  const started = Date.now();
  await timed.unlock("yok@x.test");
  assert.ok(Date.now() - started >= 55);
  const noAudit = world(); noAudit.fail.audit = true;
  assert.equal((await noAudit.unlock()).status, 502); assert.equal(noAudit.store.size, 0);
  ok("her başarısızlık aynı 401 ve taban süre; denetim yazılamazsa onay yok");
}
{
  const w = world();
  for (let i = 0; i < 5; i++) assert.equal((await w.unlock("a@x.test", "000000")).status, 401);
  assert.deepEqual([(await w.unlock()).status, (await w.unlock(" A@X.TEST ")).body], [429, { error: "RATE_LIMITED" }]);
  const all = world();
  for (let i = 0; i < 30; i++) await all.unlock(`k${i}@x.test`);
  assert.equal((await all.unlock()).status, 429);
  ok("e-posta başına 5, toplam 30 (15 dk) sonra 429");
}

// --- onay
const open = async (w) => (await w.unlock()).body.grant;
{
  const w = world();
  const grant = await open(w);
  for (const bad of ["", "x".repeat(43)]) assert.deepEqual((await w.act(bad, "deploy")).body, { error: "LOCKED" });
  w.now = GRANT_TTL_SECONDS;
  const expired = await w.act(grant, "deploy");
  assert.deepEqual([expired.status, expired.body], [401, { error: "LOCKED" }]);
  ok("eksik/yanlış/süresi dolmuş onay -> LOCKED");
  for (const demote of [(x) => { x.role = null; }, (x) => { x.mfaOn = false; }]) {
    const d = world(); const g = await open(d); demote(d);
    assert.equal((await d.act(g, "deploy")).status, 401);
    assert.equal(d.calls.length, 0); assert.equal(d.store.size, 0);
    assert.equal(d.audit.at(-1).detail.success, false);
  }
  ok("kilit açtıktan sonra yetkisi alınan yönetici -> LOCKED, onay silinir");
}

// --- işlemler
{
  const w = world();
  const grant = await open(w);
  const expect = async (action, params, calls) => {
    w.calls.length = 0; w.audit.length = 0;
    const r = await w.act(grant, action, params);
    assert.equal(r.status, 200, `${action} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.ok, true); assert.ok(r.body.message); assert.ok(r.body.data);
    assert.deepEqual(w.calls, calls, action);
    const last = w.audit.at(-1);
    assert.deepEqual([last.admin, last.action, last.targetId, last.detail.success], [ADMIN, `ENGINE_ADMIN_${action.toUpperCase()}`, DEP, true]);
    return r;
  };
  await expect("deploy", {}, [["deploy", OWNER, DEP]]);
  for (const a of ["restart", "stop", "start"]) await expect(a, {}, [["control", OWNER, DEP, a, { byUser: true }]]);
  await expect("set_auto_deploy", { enabled: false }, [["setAutoDeploy", OWNER, DEP, false]]);
  await expect("set_branch", { branch: "dev" }, [["findDeployment", OWNER, DEP], ["updateDeployment", OWNER, DEP, { name: "Proje", repoUrl: "https://github.com/a/b", branch: "dev" }]]);
  await expect("rollback", { buildId: "build-old-1" }, [["rollbackBuild", OWNER, DEP, "build-old-1"]]);
  const options = await expect("rollback_options", {}, [["listRollbackOptions", OWNER, DEP]]);
  assert.deepEqual(options.body.data.options, [{ buildId: "build-old-1", commit: "c0", message: "", createdAt: "t0" }]);
  const set = await expect("env_set", { key: "API_KEY", value: SECRET, buildTime: false },
    [["setEnvVar", OWNER, DEP, "API_KEY", SECRET, false], ["applyRuntimeEnvironment", OWNER, DEP]]);
  assert.deepEqual(set.body.data, { applyMode: "RESTART", applied: true });
  assert.equal(w.audit.at(-1).detail.key, "API_KEY");
  w.applyMode = "REBUILD";
  await expect("env_set", { key: "VITE_X", value: SECRET }, [["setEnvVar", OWNER, DEP, "VITE_X", SECRET, undefined]]);
  w.envs = [{ uuid: "e1", key: "API_KEY", value: SECRET, is_buildtime: false }, { uuid: "e2", key: "OTHER", value: SECRET }];
  const removed = await expect("env_remove", { key: "API_KEY" },
    [["listEnv", OWNER, DEP], ["removeEnvVar", OWNER, DEP, "e1"], ["applyRuntimeEnvironment", OWNER, DEP]]);
  assert.ok(!removed.raw.includes(SECRET));
  const missing = await w.act(grant, "env_remove", { key: "NOPE" });
  assert.deepEqual([missing.status, missing.body.error], [422, "ENV_NOT_FOUND"]);
  ok("her işlem doğru işlevi sahibin kimliğiyle çağırır; denetim yazılır");

  // ortam değeri hiçbir yanıta, günlüğe, denetime girmez (hata yollarında da)
  w.applyMode = "RESTART";
  w.audit.length = 0; w.logs.length = 0;
  const seen = [];
  for (const [name, error] of [
    ["setEnvVar", Object.assign(new Error(`422 ${SECRET}`), { name: "CoolifyError", status: 422, body: SECRET })],
    ["setEnvVar", new Error(SECRET)],
    ["applyRuntimeEnvironment", new DeployError("BUILD_IN_PROGRESS", "Bu uygulamada işlem sürüyor")],
  ]) {
    w.fail = { [name]: error };
    seen.push(await w.act(grant, "env_set", { key: "API_KEY", value: SECRET }));
  }
  assert.deepEqual(seen.map((r) => r.status), [502, 502, 200]);
  assert.deepEqual(seen[0].body, { error: "UPSTREAM" });
  assert.equal(seen[2].body.data.applied, false);
  assert.ok(!JSON.stringify([seen.map((r) => r.raw), w.audit, w.logs]).includes(SECRET));
  ok("ortam değeri yanıtta, günlükte, denetimde yok");

  w.fail = { deploy: new DeployError("SERVICE_SUSPENDED", "Hizmet askıya alınmış") };
  const suspended = await w.act(grant, "deploy");
  assert.deepEqual([suspended.status, suspended.body], [409, { error: "SERVICE_SUSPENDED", message: "Hizmet askıya alınmış" }]);
  assert.deepEqual([w.audit.at(-1).detail.success, w.audit.at(-1).detail.code], [false, "SERVICE_SUSPENDED"]);
  w.fail = { deploy: new DeployError("DEPLOYMENT_NOT_FOUND", "x") };
  assert.equal((await w.act(grant, "deploy")).status, 404);
  ok("askıdaki hizmet -> 409 kodlu hata, denetime başarısız yazılır");

  w.fail = {}; w.calls.length = 0;
  const unknown = await w.act(grant, "deploy", {}, "b".repeat(24));
  assert.deepEqual([unknown.status, unknown.body], [404, { error: "UNKNOWN_RESOURCE" }]);
  assert.equal(w.audit.at(-1).detail.success, false);
  for (const [action, params] of [
    ["delete", {}], ["toString", {}], ["deploy", { force: true }], ["set_auto_deploy", { enabled: "yes" }], ["set_branch", { branch: "" }],
    ["set_branch", { branch: "a".repeat(101) }], ["env_set", { key: "1BAD", value: "v" }], ["env_set", { key: "A", value: 1 }],
    ["env_set", { key: "A", value: "v", extra: 1 }], ["env_remove", {}], ["rollback", { buildId: "../x" }],
  ]) assert.equal((await w.act(grant, action, params)).status, 422, `${action} ${JSON.stringify(params)}`);
  for (const body of [{ uuid: UUID, action: "deploy" }, { uuid: UUID, action: "deploy", params: {}, x: 1 }, { uuid: "UPPER", action: "deploy", params: {} }, undefined]) {
    assert.equal((await w.request("actions", { headers: { "x-admin-grant": grant }, body })).status, 422);
  }
  assert.equal((await w.request("actions", { headers: { "x-admin-grant": grant }, badJson: true })).status, 422);
  assert.equal(w.calls.length, 0);
  ok("bilinmeyen uuid -> 404; bilinmeyen işlem/parametre -> 422, hiçbir işlev çağrılmaz");

  w.fail = { audit: true };
  assert.equal((await w.act(grant, "stop")).status, 502); assert.equal(w.calls.length, 0);
  w.fail = {};
  let last;
  for (let i = 0; i < 61; i++) last = await w.act(grant, "rollback_options");
  assert.deepEqual([last.status, last.body], [429, { error: "RATE_LIMITED" }]);
  ok("denetim yazılamazsa işlem yapılmaz; yönetici başına işlem sınırı");
}

// --- uuid çözümü
{
  const rows = { [UUID]: [{ kind: "database", user_id: "z" }, { kind: "application", user_id: OWNER }], svc: [{ kind: "service", user_id: OWNER }] };
  const users = [];
  const resolve = createResourceResolver({
    lookupOwners: async ([u]) => rows[u] ?? [],
    withUser: async (userId) => { users.push(userId); return [{ id: DEP }]; },
  });
  assert.deepEqual(await resolve(UUID), { deploymentId: DEP, userId: OWNER });
  assert.equal(await resolve("svc"), null); assert.equal(await resolve("none"), null);
  assert.deepEqual(users, [OWNER]);
  ok("yalnız APPLICATION dağıtımları, sahibin bağlamında");
}

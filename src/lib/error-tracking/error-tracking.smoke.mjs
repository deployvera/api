import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { startFakeGlitchTip } from "./fake-glitchtip.mjs";
import { createMemoryStore } from "./memory-store.mjs";
import { errorTrackingConfig, ingestLimitFor, PLAN_INGEST_LIMITS, RETENTION_DAYS } from "./config.js";
import { evaluateEligibility } from "./eligibility.js";
import { createGlitchTipClient } from "./client.js";
import { createErrorTrackingService } from "./service.js";
import { createErrorTrackingRouter } from "./routes.js";
import { createAlertHandler, createAlertLimiter, parseAlertPayload, tokenMatches, ALERT_JSON_OPTIONS, alertParseErrorHandler } from "./alerts.js";
import { reconcileErrorTracking } from "./reconcile.js";

process.env.INTERNAL_MODE = "false";
const { errorTrackingAlertTemplate } = await import("../mailer.js");

const WEBHOOK_TOKEN = "hook-token-0123456789abcdef";
const BOT = "bot-token-for-tests";
const fake = await startFakeGlitchTip({ token: BOT });
const baseEnv = { GLITCHTIP_ADMIN_URL: fake.url, GLITCHTIP_BOT_TOKEN: BOT, GLITCHTIP_ALERT_WEBHOOK_TOKEN: WEBHOOK_TOKEN, GLITCHTIP_PUBLIC_HOST: "gt.example.test" };
const config = errorTrackingConfig(baseEnv);
assert.equal(config.enabled, true);

// ---- config: hepsi yoksa KAPALI, https zorunlu (loopback hariç), token en az 16 karakter
for (const missing of ["GLITCHTIP_ADMIN_URL", "GLITCHTIP_BOT_TOKEN", "GLITCHTIP_ALERT_WEBHOOK_TOKEN"]) {
  assert.equal(errorTrackingConfig({ ...baseEnv, [missing]: "" }).enabled, false, missing);
}
assert.equal(errorTrackingConfig({ ...baseEnv, GLITCHTIP_ADMIN_URL: "http://glitchtip.example.com" }).enabled, false, "http uzak adres reddedilir");
assert.equal(errorTrackingConfig({ ...baseEnv, GLITCHTIP_ALERT_WEBHOOK_TOKEN: "short" }).enabled, false);
assert.equal(errorTrackingConfig({ ...baseEnv, GLITCHTIP_PUBLIC_HOST: undefined }).publicHost, "glitchtip.deployvera.com");
assert.equal(errorTrackingConfig({}).enabled, false);
console.log("✓ config: eksik env = kapalı");

// ---- plan sabitleri
assert.deepEqual(PLAN_INGEST_LIMITS, { trial: 1000, "container-basic": 1000, "container-standard": 5000, "container-pro": 20000 });
assert.deepEqual(ingestLimitFor({ plan_id: "container-pro", is_trial: false }), { count: 20000, windowSeconds: 3600 });
assert.deepEqual(ingestLimitFor({ plan_id: "container-pro", is_trial: true }), { count: 1000, windowSeconds: 3600 });
assert.equal(RETENTION_DAYS, 30);

// ---- uygunluk
const now = new Date("2026-12-08T12:00:00Z");
const future = "2026-12-20T00:00:00Z"; const past = "2026-12-01T00:00:00Z";
const E = (s) => evaluateEligibility({ plan_kind: "CONTAINER", status: "ACTIVE", unit_price: 7, is_trial: false, ...s }, now);
assert.deepEqual(E({ plan_id: "container-free", unit_price: 0 }), { eligible: false, reason: "free_plan" });
assert.deepEqual(E({ plan_id: "container-free", is_trial: true, period_ends_at: future }), { eligible: false, reason: "free_plan" });
assert.deepEqual(E({ plan_id: "container-basic", is_trial: true, period_ends_at: future }), { eligible: true, reason: null });
assert.deepEqual(E({ plan_id: "container-basic", is_trial: true, period_ends_at: past }), { eligible: false, reason: "trial_ended" });
assert.deepEqual(E({ plan_id: "container-basic", is_trial: true, period_ends_at: null }), { eligible: false, reason: "trial_ended" });
assert.deepEqual(E({ plan_id: "container-basic", is_trial: true, period_ends_at: future, status: "SUSPENDED" }), { eligible: false, reason: "trial_ended" });
assert.deepEqual(E({ plan_id: "container-standard" }), { eligible: true, reason: null });
assert.deepEqual(E({ plan_id: "container-standard", status: "SUSPENDED" }), { eligible: false, reason: "not_configured" });
assert.deepEqual(E({ plan_id: "container-standard", status: "TERMINATED" }), { eligible: false, reason: "not_configured" });
assert.deepEqual(E({ plan_id: "container-standard", unit_price: 0 }), { eligible: true, reason: null }, "fiyatı 0 olan ücretli plan (hediye/yönetici hizmeti) uygundur");
assert.deepEqual(E({ plan_id: "container-standard", unit_price: 0, status: "SUSPENDED" }), { eligible: false, reason: "not_configured" }, "askıdaki hediye hizmet uygun değildir");
assert.deepEqual(E({ plan_id: "container-pro", unit_price: 0, is_complimentary_grant: true }), { eligible: true, reason: null });
assert.deepEqual(E({ plan_id: "shared-x", plan_kind: "MANUAL" }), { eligible: false, reason: "not_configured" });
console.log("✓ uygunluk: free_plan / trial_ended / ücretli");

// ---- örnek veri: iki kiracı
const services = new Map();
const users = new Map([
  ["user-a", { email: "owner-a@example.test", name: "Ada", lang: "tr" }],
  ["user-b", { email: "owner-b@example.test", name: "Bob", lang: "de" }],
]);
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const addService = (n, user, over = {}) => {
  const s = { id: uid(n), user_id: user, plan_id: "container-standard", plan_kind: "CONTAINER", status: "ACTIVE", is_trial: false, unit_price: 29, period_ends_at: null, label: `Proje ${n}`, ...over };
  services.set(s.id, s);
  return s;
};
const SA = addService(1, "user-a");
const SA2 = addService(2, "user-a");
const SB = addService(3, "user-b", { plan_id: "container-pro" });
const FREE = addService(4, "user-a", { plan_id: "container-free", unit_price: 0 });
const TRIAL = addService(5, "user-a", { plan_id: "container-basic", is_trial: true, unit_price: 0, period_ends_at: "2099-01-01T00:00:00Z" });
const ENDED = addService(6, "user-a", { plan_id: "container-basic", is_trial: true, unit_price: 0, period_ends_at: "2020-01-01T00:00:00Z" });
const BASIC = addService(7, "user-a", { plan_id: "container-basic" });

const logs = [];
const logger = { warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)), log: () => {} };
const origErr = console.error; const origWarn = console.warn;
console.error = (...a) => logs.push(a.join(" ")); console.warn = (...a) => logs.push(a.join(" "));

const store = createMemoryStore({ services, users });
const client = createGlitchTipClient({ adminUrl: config.adminUrl, botToken: config.botToken });
const svc = createErrorTrackingService({ client, store, config, logger });

const passthrough = (_req, _res, next) => next();
const app = express();
app.use("/api", express.json());
const fakeAuth = (req, res, next) => {
  const u = req.headers["x-test-user"];
  if (!u) return res.status(401).json({ status: "Unauthorized" });
  req.user = { id: String(u), email: `${u}@example.test` };
  next();
};
const findService = async (userId, id) => { const s = services.get(id); return s && s.user_id === userId && s.status !== "TERMINATED" ? { ...s } : undefined; };
app.use("/api", createErrorTrackingRouter({
  requireAuth: fakeAuth, findService, resourceUserId: (req) => req.resourceOwnerId ?? req.user.id,
  service: svc, store, config, limiters: { create: passthrough, mutate: passthrough, read: passthrough },
}));
const sent = [];
const limiter = createAlertLimiter({ redis: null });
const alertHandler = createAlertHandler({ config, store, limiter, logger, send: async (m) => { if (m.title.includes("MAILFAIL")) throw new Error("smtp down"); sent.push(m); } });
app.post("/internal/glitchtip-alerts/:token", express.json(ALERT_JSON_OPTIONS), alertParseErrorHandler, alertHandler);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${server.address().port}`;
const req = async (method, path, { user = "user-a", body } = {}) => {
  const res = await fetch(`${api}${path}`, { method, headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, raw: text, headers: res.headers };
};
const et = (s, tail = "") => `/api/services/${s.id}/error-tracking${tail}`;

// ---- yetkilendirme
assert.equal((await req("GET", et(SA), { user: null })).status, 401);

// ---- etkinleştirme: uygunsuz planlar
let r = await req("POST", et(FREE));
assert.equal(r.status, 403); assert.deepEqual(r.body, { status: "ERROR_TRACKING_NOT_ELIGIBLE", code: "ERROR_TRACKING_NOT_ELIGIBLE", reason: "free_plan" });
r = await req("POST", et(ENDED));
assert.equal(r.status, 403); assert.equal(r.body.reason, "trial_ended");
assert.equal(fake.state.orgs.size, 0, "uygunsuz planda GlitchTip'e hiç çağrı yapılmaz");
r = await req("GET", et(FREE));
assert.deepEqual(r.body, { eligible: false, reason: "free_plan", enabled: false, status: null, dsn: null, webUrl: null, ingestRateLimit: null, retentionDays: 30 });
r = await req("GET", et(TRIAL));
assert.deepEqual(r.body, { eligible: true, reason: null, enabled: false, status: null, dsn: null, webUrl: null, ingestRateLimit: null, retentionDays: 30 });
console.log("✓ uygunsuz plan: 403 + GET durumu");

// ---- etkinleştirme: ücretli (standard)
r = await req("POST", et(SA));
assert.equal(r.status, 201, r.raw);
assert.deepEqual(Object.keys(r.body).sort(), ["dsn", "eligible", "enabled", "ingestRateLimit", "reason", "retentionDays", "status", "webUrl"]);
assert.equal(r.body.enabled, true); assert.equal(r.body.status, "active"); assert.equal(r.body.eligible, true); assert.equal(r.body.reason, null);
assert.deepEqual(r.body.ingestRateLimit, { count: 5000, windowSeconds: 3600 });
const rowA = await store.get(SA.id);
assert.match(r.body.dsn, /^https:\/\/pub\d+0123456789abcdef@gt\.example\.test\/\d+$/);
assert.equal(r.body.dsn, `https://${rowA.key_public}@gt.example.test/${rowA.project_id}`);
assert.equal(rowA.org_slug, "dv-00000000", "organizasyon adı DV-<kısa id>");
const projA = fake.findProject(rowA.org_slug, rowA.project_slug);
assert.equal(projA.keys.length, 1, "varsayılan anahtar yeniden kullanılır");
assert.deepEqual(projA.keys[0].rateLimit, { count: 5000, window: 3600 });
assert.equal(projA.platform, "node");
assert.equal(projA.alerts.length, 0, "uyarılar yoklamayla gider: webhook uyarı kuralı oluşturulmaz");
// idempotent
const orgsBefore = fake.state.orgs.size;
r = await req("POST", et(SA));
assert.equal(r.status, 200); assert.equal(fake.state.orgs.size, orgsBefore, "ikinci POST yeni organizasyon açmaz");
assert.equal(r.body.dsn, `https://${rowA.key_public}@gt.example.test/${rowA.project_id}`);

// ---- GlitchTip arayüzüne doğrudan erişim: hesap e-postası organizasyona davet edilir
assert.equal(r.body.webUrl, "https://gt.example.test/");
r = await req("POST", et(SA, "/access"));
assert.equal(r.status, 200, r.raw);
assert.deepEqual(r.body, { email: "user-a@example.test", alreadyMember: false, url: "https://gt.example.test/" });
assert.deepEqual(fake.state.orgs.get(rowA.org_slug).members.get("user-a@example.test"), { orgRole: "manager", teams: [rowA.team_slug] }, "owner değil manager");
r = await req("POST", et(SA, "/access"));
assert.equal(r.body.alreadyMember, true, "ikinci davet 409 -> zaten üye");
assert.equal((await req("POST", et(SA, "/access"), { user: "user-b" })).status, 404, "başka hesap davet isteyemez");
assert.equal((await req("POST", et(TRIAL, "/access"))).status, 404, "etkin olmayan hizmette davet yok");
// Canlıdaki gibi kullanıcı kaydı kapalı: hesabı olmayan e-posta davet edilemez -> genel UPSTREAM değil, ayırt edilebilir kod
fake.state.registrationOpen = false;
fake.state.orgs.get(rowA.org_slug).members.clear();
r = await req("POST", et(SA, "/access"));
assert.equal(r.status, 409, r.raw);
assert.deepEqual(r.body, { status: "ERROR_TRACKING_ACCESS_CLOSED", code: "ERROR_TRACKING_ACCESS_CLOSED" }, "ayrıntısız, upstream değil");
fake.state.users.add("user-a@example.test");
r = await req("POST", et(SA, "/access"));
assert.equal(r.status, 200, "GlitchTip hesabı olan e-posta kayıt kapalıyken de davet edilir");
fake.state.registrationOpen = true;
fake.state.failures.push({ match: /^POST \/api\/0\/organizations\/[^/]+\/members\/$/, status: 403, times: 1 });
fake.state.orgs.get(rowA.org_slug).members.clear();
r = await req("POST", et(SA, "/access"));
assert.equal(r.status, 502, "başka 403 (ör. belirteçte member:write yok) yine UPSTREAM");
assert.equal(r.body.code, "ERROR_TRACKING_UPSTREAM");
console.log("✓ GlitchTip erişimi: davet, tekrar, yetkisiz");
r = await req("GET", et(SA)); assert.equal(r.status, 200); assert.equal(r.body.enabled, true);
// plan başına hız sınırları
for (const [svcRow, expected, user] of [[TRIAL, 1000, "user-a"], [BASIC, 1000, "user-a"], [SB, 20000, "user-b"]]) {
  const x = await req("POST", et(svcRow), { user }); assert.equal(x.status, 201, x.raw);
  assert.deepEqual(x.body.ingestRateLimit, { count: expected, windowSeconds: 3600 });
  const row = await store.get(svcRow.id);
  assert.equal(fake.findProject(row.org_slug, row.project_slug).keys[0].rateLimit.count, expected);
}
// anahtarsız GlitchTip: createKey yolu
{
  const noKey = await startFakeGlitchTip({ token: BOT, defaultKey: false });
  const c2 = createGlitchTipClient({ adminUrl: noKey.url, botToken: BOT });
  const st2 = createMemoryStore({ services, users });
  const s2 = createErrorTrackingService({ client: c2, store: st2, config, logger });
  const out = await s2.enable(SA2);
  assert.equal(out.created, true);
  const row = await st2.get(SA2.id);
  assert.equal(noKey.findProject(row.org_slug, row.project_slug).keys.length, 1);
  assert.ok(noKey.state.calls.some((c) => c.method === "POST" && /\/keys\/$/.test(c.path)));
  await noKey.close();
}
console.log("✓ etkinleştirme: DSN, hız sınırı, uyarı kuralı, idempotent");

// ---- geri alma (rollback)
const enableFail = async (match, label) => {
  const before = fake.state.orgs.size;
  fake.state.failures.push({ match, status: 500, times: 1 });
  const res = await req("POST", et(SA2));
  assert.equal(res.status, 502, label);
  assert.deepEqual(res.body, { status: "ERROR_TRACKING_UPSTREAM", code: "ERROR_TRACKING_UPSTREAM" }, "ayrıntısız");
  assert.ok(!res.raw.includes("s3cr3t") && !res.raw.includes("upstream detail"), label);
  assert.equal(await store.get(SA2.id), null, `${label}: kısmi kayıt yok`);
  assert.equal(fake.state.orgs.size, before, `${label}: organizasyon geri alındı`);
};
await enableFail(/POST \/api\/0\/teams\//, "project");
await enableFail(/POST \/api\/0\/organizations\/[^/]+\/teams\//, "team");
await enableFail(/PUT \/api\/0\/projects\/.*\/keys\//, "key");
// rollback silmesi de başarısızsa kuyruğa alınır ve sonra temizlenir
{
  const before = fake.state.orgs.size;
  fake.state.failures.push({ match: /PUT \/api\/0\/projects\/.*\/keys\//, status: 500, times: 1 });
  fake.state.failures.push({ match: /DELETE \/api\/0\/organizations\//, status: 500, times: 1 });
  r = await req("POST", et(SA2));
  assert.equal(r.status, 502);
  assert.equal(fake.state.orgs.size, before + 1, "silinemeyen organizasyon kaldı");
  assert.equal(store.pending.size, 1, "silme kuyruğunda");
  const st = await reconcileErrorTracking({ client, store, logger });
  assert.equal(fake.state.orgs.size, before); assert.equal(store.pending.size, 0); assert.ok(st.deleted >= 1);
}
console.log("✓ geri alma: kısmi kayıt yok, başarısız silme kuyruğa");

// ---- zaman aşımı: ayrıntısız 502
{
  const slow = createGlitchTipClient({ adminUrl: config.adminUrl, botToken: BOT, timeoutMs: 150 });
  fake.state.hang = /POST \/api\/0\/organizations\/$/;
  const sSlow = createErrorTrackingService({ client: slow, store: createMemoryStore({ services, users }), config, logger });
  const t0 = Date.now();
  await assert.rejects(() => sSlow.enable(SA2), (e) => e.code === "ERROR_TRACKING_UPSTREAM" && e.status === 502);
  assert.ok(Date.now() - t0 < 2000);
  fake.state.hang = null;
}
console.log("✓ zaman aşımı → 502");

// ---- kiracılar arası erişim
const issueA = fake.seedIssue(rowA.org_slug, rowA.project_slug);
const rowB = await store.get(SB.id);
const issueB = fake.seedIssue(rowB.org_slug, rowB.project_slug, { title: "B secret issue" });
for (const [m, p, body] of [["GET", ""], ["POST", ""], ["DELETE", ""], ["GET", "/issues"], ["GET", `/issues/${issueA.id}`], ["PUT", `/issues/${issueA.id}`, { status: "resolved" }]]) {
  const x = await req(m, et(SA, p), { user: "user-b", body });
  assert.equal(x.status, 404, `${m} ${p}`); assert.equal(x.body.code, "SERVICE_NOT_FOUND");
}
assert.ok(await store.get(SA.id), "başka kullanıcının DELETE'i etkisiz");
// kendi servisi üzerinden başka kiracının issue'su: 404, yazma yok
r = await req("GET", et(SA, `/issues/${issueB.id}`)); assert.equal(r.status, 404); assert.equal(r.body.code, "ISSUE_NOT_FOUND");
const putsBefore = fake.state.calls.filter((c) => c.method === "PUT" && /issues/.test(c.path)).length;
r = await req("PUT", et(SA, `/issues/${issueB.id}`), { body: { status: "resolved" } }); assert.equal(r.status, 404);
assert.equal(fake.state.calls.filter((c) => c.method === "PUT" && /issues/.test(c.path)).length, putsBefore, "yabancı issue'ya PUT gitmez");
assert.equal(fake.state.issues.get(issueB.id).status, "unresolved");
r = await req("GET", et(SA, "/issues/abc")); assert.equal(r.status, 404);
r = await req("GET", et(SA, "/issues/1%2F..%2F2")); assert.equal(r.status, 404);
// istemci slug/proje gönderse de yok sayılır
const callsBefore = fake.state.calls.length;
r = await req("GET", et(SA, `/issues?org=${rowB.org_slug}&project=${rowB.project_slug}&projectId=${rowB.project_id}`));
assert.equal(r.status, 200);
for (const c of fake.state.calls.slice(callsBefore)) assert.ok(c.path.includes(`/${rowA.org_slug}/${rowA.project_slug}/`) || c.path.includes(`/organizations/${rowA.org_slug}/`), c.path);
r = await req("GET", `/api/services/${uid(99)}/error-tracking`); assert.equal(r.status, 404);
r = await req("GET", "/api/services/not-a-uuid/error-tracking"); assert.equal(r.status, 404);
// ortak çalışan (resourceOwner farklı) engellenir
{
  const app2 = express(); app2.use(express.json());
  app2.use("/api", createErrorTrackingRouter({ requireAuth: (rq, _s, n) => { rq.user = { id: "user-b" }; rq.resourceOwnerId = "user-a"; n(); }, findService, resourceUserId: (rq) => rq.resourceOwnerId ?? rq.user.id, service: svc, store, config, limiters: { create: passthrough, mutate: passthrough, read: passthrough } }));
  const s2 = http.createServer(app2); await new Promise((ok) => s2.listen(0, "127.0.0.1", ok));
  const res = await fetch(`http://127.0.0.1:${s2.address().port}/api/services/${SA.id}/error-tracking`);
  assert.equal(res.status, 404); s2.close();
}
console.log("✓ kiracılar arası erişim: 404, GlitchTip'e yabancı yazma yok");

// ---- issue listesi / beyaz liste
for (let i = 0; i < 60; i++) fake.seedIssue(rowA.org_slug, rowA.project_slug, { title: `bulk ${i}` });
fake.seedIssue(rowA.org_slug, rowA.project_slug, { title: "closed one", status: "resolved" });
r = await req("GET", et(SA, "/issues?limit=500"));
assert.equal(r.status, 200); assert.equal(r.body.issues.length, 50, "limit en çok 50");
assert.ok(r.body.nextCursor);
assert.deepEqual(Object.keys(r.body.issues[0]).sort(), ["count", "culprit", "firstSeen", "id", "lastSeen", "level", "status", "title", "type"]);
assert.equal(typeof r.body.issues[0].count, "number");
const page2 = await req("GET", et(SA, `/issues?limit=50&cursor=${encodeURIComponent(r.body.nextCursor)}`));
assert.equal(page2.status, 200); assert.ok(page2.body.issues.length >= 11); assert.equal(page2.body.nextCursor, null);
r = await req("GET", et(SA, "/issues?status=resolved")); assert.deepEqual(r.body.issues.map((i) => i.title), ["closed one"]);
for (const bad of ["status=bogus", "limit=0", "limit=abc", "cursor=a%20b%3B", "status=a&status=b"]) assert.equal((await req("GET", et(SA, `/issues?${bad}`))).status, 400, bad);
// durum yok → 404 etkin değil
r = await req("GET", et(BASIC, "/issues"), { user: "user-a" }); assert.equal(r.status, 200);
r = await req("GET", et(SA2, "/issues")); assert.equal(r.status, 404); assert.equal(r.body.code, "ERROR_TRACKING_NOT_ENABLED");

r = await req("GET", et(SA, `/issues/${issueA.id}`));
assert.equal(r.status, 200);
assert.deepEqual(Object.keys(r.body).sort(), ["issue", "latestEvent"]);
assert.deepEqual(Object.keys(r.body.issue).sort(), ["count", "culprit", "firstSeen", "id", "lastSeen", "level", "status", "title", "type"]);
const ev = r.body.latestEvent;
assert.deepEqual(Object.keys(ev).sort(), ["environment", "eventId", "exception", "message", "platform", "release", "request", "tags", "timestamp"]);
assert.deepEqual(Object.keys(ev.exception).sort(), ["frames", "type", "value"]);
assert.deepEqual(Object.keys(ev.exception.frames[0]).sort(), ["colno", "filename", "function", "inApp", "lineno"]);
assert.deepEqual(ev.request, { url: "https://shop.example/api/pay", method: "POST" }, "sorgu dizgesi atılır");
assert.equal(ev.environment, "production"); assert.equal(ev.release, "1.2.3"); assert.equal(ev.exception.frames[0].lineno, 10);
assert.deepEqual(ev.tags, [{ key: "environment", value: "production" }, { key: "browser", value: "Chrome" }]);
for (const leak of ["victim@example.com", "203.0.113.9", "hunter2", "sid=ABC", "Bearer XYZ", "4242", "SECRET_KEY", "secret code", "permalink", "SECRET#frag", "token=SECRET", "Cookie", "dbPassword", "auth_token"]) {
  assert.ok(!r.raw.includes(leak), `sızıntı: ${leak}`);
}
console.log("✓ issue listesi ve beyaz liste");

// ---- issue durum güncelleme
r = await req("PUT", et(SA, `/issues/${issueA.id}`), { body: { status: "resolved" } });
assert.equal(r.status, 200); assert.equal(r.body.issue.status, "resolved"); assert.deepEqual(Object.keys(r.body), ["issue"]);
r = await req("PUT", et(SA, `/issues/${issueA.id}`), { body: { status: "ignored" } }); assert.equal(r.body.issue.status, "ignored");
r = await req("PUT", et(SA, `/issues/${issueA.id}`), { body: { status: "unresolved" } }); assert.equal(r.body.issue.status, "unresolved");
r = await req("PUT", et(SA, `/issues/${issueA.id}`), { body: { status: "deleted" } }); assert.equal(r.status, 400);
r = await req("PUT", et(SA, `/issues/${issueA.id}`), { body: {} }); assert.equal(r.status, 400);
fake.state.failures.push({ match: /GET \/api\/0\/organizations\/.*\/issues\/\d+\/$/, status: 500, times: 1 });
r = await req("GET", et(SA, `/issues/${issueA.id}`)); assert.equal(r.status, 502); assert.ok(!r.raw.includes("s3cr3t"));
console.log("✓ issue durumu güncelleme");

// ---- uyarı e-postası şablonu
{
  const tr = errorTrackingAlertTemplate({ lang: "tr", title: "TypeError: x\n<script>alert(1)</script>", projectName: "Mağaza", serviceId: SA.id });
  assert.ok(tr.subject.startsWith("Yeni hata:")); assert.ok(!tr.html.includes("<script>")); assert.ok(tr.html.includes(`/clientarea/services/${SA.id}`));
  const en = errorTrackingAlertTemplate({ lang: "de", title: "Boom", projectName: "Shop", serviceId: SA.id });
  assert.ok(en.subject.startsWith("New error:"), "tr dışı diller en'e düşer");
  assert.doesNotMatch(`${tr.text}${en.text}${en.html}`, /undefined|null|NaN|\[object/);
}

// ---- webhook
assert.equal(tokenMatches("abc", "abc"), true); assert.equal(tokenMatches("abd", "abc"), false); assert.equal(tokenMatches(undefined, "abc"), false);
const slack = (title, over = {}) => ({
  alias: "GlitchTip", text: "GlitchTip Alert",
  attachments: [{ title, title_link: `https://glitchtip.example/${rowA.org_slug}/issues/${issueA.id}`, text: "app.js", color: "#e52b50", fields: [{ title: "Project", value: rowA.project_slug, short: true }], mrkdwn_in: ["text"], ...over }],
  sections: [{ activityTitle: title, activitySubtitle: `[${rowA.project_slug}](https://glitchtip.example/${rowA.org_slug}/issues/${issueA.id})` }],
});
const hook = (token, body) => fetch(`${api}/internal/glitchtip-alerts/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
assert.equal((await hook("wrong-token", slack("x"))).status, 404);
assert.equal((await hook(WEBHOOK_TOKEN, slack("TypeError: a is undefined"))).status, 200);
assert.equal(sent.length, 1);
assert.deepEqual({ ...sent[0], title: undefined }, { userId: "user-a", to: "owner-a@example.test", lang: "tr", title: undefined, projectName: "Proje 1", serviceId: SA.id });
assert.equal(sent[0].title, "TypeError: a is undefined");
await hook(WEBHOOK_TOKEN, slack("TypeError: a is undefined")); assert.equal(sent.length, 1, "aynı başlık saatte en çok 1");
await hook(WEBHOOK_TOKEN, slack("  typeerror:   A is undefined ")); assert.equal(sent.length, 1, "başlık normalleştirilir");
for (let i = 0; i < 30; i++) await hook(WEBHOOK_TOKEN, slack(`distinct error ${i}`));
assert.equal(sent.length, 20, "servis başına günde en çok 20");
// ayrı servis ayrı sayaç
{
  const rowBasic = await store.get(BASIC.id);
  const res = await hook(WEBHOOK_TOKEN, { attachments: [{ title: "other", title_link: `https://g/${rowBasic.org_slug}/issues/1`, fields: [{ title: "Project", value: rowBasic.project_slug }] }] });
  assert.equal(res.status, 200); assert.equal(sent.length, 21); assert.equal(sent.at(-1).serviceId, BASIC.id);
}
// belirsiz / kötü girdiler: hep 200, e-posta yok
const n0 = sent.length;
for (const body of [{}, null, "text", { attachments: "x" }, { attachments: [{ title: "t", title_link: "https://g/unknown-org/issues/1" }] }, { attachments: [{ title: "t", fields: [{ title: "Project", value: "nope" }] }] }, slack("MAILFAIL smtp")]) {
  const res = await fetch(`${api}/internal/glitchtip-alerts/${WEBHOOK_TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
}
assert.equal(sent.length, n0);
// askıdaki proje e-posta göndermez
await store.setStatus(SA.id, "suspended"); await hook(WEBHOOK_TOKEN, slack("while suspended")); assert.equal(sent.length, n0); await store.setStatus(SA.id, "active");
const parsed = parseAlertPayload({ text: "plain alert", sections: [{ activityTitle: "T", activitySubtitle: "[proj](https://g/org-x/issues/9)" }] });
assert.equal(parsed.orgSlug, "org-x"); assert.equal(parsed.title, "T");
console.log("✓ webhook: token, sel koruması, kiracı eşleşmesi, hata yutma");

// ---- yaşam döngüsü uzlaştırması
const recon = () => reconcileErrorTracking({ client, store, logger, now: () => new Date(RECON_NOW) });
let RECON_NOW = "2026-12-08T12:00:00Z";
const throttleOf = (s) => { const row = store.rows.get(s.id); return fake.findProject(row.org_slug, row.project_slug).eventThrottleRate; };
// deneme bitti
TRIAL.period_ends_at = "2026-12-01T00:00:00Z";
fake.state.failures.push({ match: /PUT \/api\/0\/projects\/[^/]+\/[^/]+\/$/, status: 500, times: 1 });
let st = await recon();
assert.equal(st.failed, 1); assert.equal((await store.get(TRIAL.id)).status, "active", "GlitchTip başarısızsa durum değişmez"); assert.equal(throttleOf(TRIAL), 0);
st = await recon();
assert.equal((await store.get(TRIAL.id)).status, "suspended"); assert.equal(throttleOf(TRIAL), 100, "proje kısıtı %100: askıdaki projeye ingest reddedilir");
assert.ok(fake.state.orgs.has((await store.get(TRIAL.id)).org_slug), "veri korunur");
assert.equal((await store.get(SA.id)).status, "active", "uygun servise dokunulmaz");
// yeniden uygun
TRIAL.is_trial = false; TRIAL.unit_price = 7; TRIAL.period_ends_at = null;
st = await recon();
assert.equal((await store.get(TRIAL.id)).status, "active"); assert.equal(throttleOf(TRIAL), 0, "devam: kısıt 0");
// ücretsiz plana düşme
BASIC.plan_id = "container-free"; BASIC.unit_price = 0;
await recon(); assert.equal((await store.get(BASIC.id)).status, "suspended");
// 29 gün: hâlâ var, 31 gün: silinir
RECON_NOW = new Date(Date.now() + 29 * 86400000).toISOString(); await recon(); assert.ok(await store.get(BASIC.id));
const basicOrg = (await store.get(BASIC.id)).org_slug;
RECON_NOW = new Date(Date.now() + 31 * 86400000).toISOString();
fake.state.failures.push({ match: /DELETE \/api\/0\/organizations\//, status: 500, times: 1 });
st = await recon();
assert.equal(await store.get(BASIC.id), null, "30 gün sonra satır silindi");
assert.ok(fake.state.orgs.has(basicOrg) && store.pending.has(basicOrg), "silme başarısız: kuyrukta");
await recon(); assert.ok(!fake.state.orgs.has(basicOrg) && store.pending.size === 0, "sonraki tick'te silindi");
// servis sonlandırıldı
const saOrg = (await store.get(SA.id)).org_slug; SA.status = "TERMINATED";
await recon(); assert.equal(await store.get(SA.id), null); assert.ok(!fake.state.orgs.has(saOrg));
// kısıtı yansıtmayan (uygulamayan) 200 yanıtı: askıya alınmaz
{
    SB.status = "SUSPENDED";
  const sticky = createGlitchTipClient({ adminUrl: config.adminUrl, botToken: BOT, fetchImpl: async (u, o) => {
    const res = await fetch(u, o);
    if (o.method === "PUT") { const j = await res.json(); return new Response(JSON.stringify({ ...j, eventThrottleRate: 0 }), { status: 200 }); }
    return res;
  } });
  RECON_NOW = new Date().toISOString();
  await reconcileErrorTracking({ client: sticky, store, logger, now: () => new Date(RECON_NOW) });
  assert.equal((await store.get(SB.id)).status, "active", "kısıt doğrulanmadan askıya alınmaz");
  SB.status = "ACTIVE";
}
console.log("✓ yaşam döngüsü: askı, yeniden etkinleştirme, 30 gün silme, kuyruk, sonlandırma");

// ---- kapatma
r = await req("DELETE", et(SB), { user: "user-b" });
assert.equal(r.status, 204); assert.equal(r.raw, "");
assert.equal(await store.get(SB.id), null); assert.ok(!fake.state.orgs.has(rowB.org_slug));
assert.equal((await req("DELETE", et(SB), { user: "user-b" })).status, 204, "idempotent");
assert.deepEqual((await req("GET", et(SB), { user: "user-b" })).body.enabled, false);
// GlitchTip silme hatası isteği bloklamaz
{
  const x = await req("POST", et(SB), { user: "user-b" }); assert.equal(x.status, 201);
  const org = (await store.get(SB.id)).org_slug;
  fake.state.failures.push({ match: /DELETE \/api\/0\/organizations\//, status: 500, times: 1 });
  assert.equal((await req("DELETE", et(SB), { user: "user-b" })).status, 204);
  assert.ok(store.pending.has(org)); await recon(); assert.ok(!fake.state.orgs.has(org));
}
console.log("✓ kapatma: 204, idempotent, silme hatası bloklamaz");

// ---- ayar yokken 503
{
  const off = errorTrackingConfig({});
  const app3 = express(); app3.use(express.json());
  app3.use("/api", createErrorTrackingRouter({ requireAuth: fakeAuth, findService, resourceUserId: (rq) => rq.user.id, service: null, store, config: off, limiters: { create: passthrough, mutate: passthrough, read: passthrough } }));
  const s3 = http.createServer(app3); await new Promise((ok) => s3.listen(0, "127.0.0.1", ok));
  for (const [m, p] of [["GET", ""], ["POST", ""], ["DELETE", ""], ["GET", "/issues"], ["GET", "/issues/1"], ["PUT", "/issues/1"]]) {
    const res = await fetch(`http://127.0.0.1:${s3.address().port}/api/services/${SA.id}/error-tracking${p}`, { method: m, headers: { "x-test-user": "user-a", "content-type": "application/json" }, body: m === "PUT" ? "{}" : undefined });
    assert.equal(res.status, 503, `${m} ${p}`); assert.equal((await res.json()).code, "ERROR_TRACKING_UNAVAILABLE");
  }
  const noAuth = await fetch(`http://127.0.0.1:${s3.address().port}/api/services/${SA.id}/error-tracking`); assert.equal(noAuth.status, 401);
  s3.close();
}
const offHook = createAlertHandler({ config: errorTrackingConfig({}), store, limiter, send: async () => { throw new Error("no"); } });
{
  const res = { code: 0, status(c) { this.code = c; return this; }, json() { return this; } };
  await offHook({ params: { token: WEBHOOK_TOKEN }, body: {} }, res); assert.equal(res.code, 404);
}
console.log("✓ ayar yokken uçlar 503, webhook 404");

// ---- gizlilik: token, e-posta, başlık hiçbir log satırında yok; bot token sunucuya gitti
console.error = origErr; console.warn = origWarn;
const everything = logs.join("\n");
for (const secret of [BOT, WEBHOOK_TOKEN, "owner-a@example.test", "TypeError: a is undefined", "s3cr3t", "upstream detail"]) assert.ok(!everything.includes(secret), `logda sızıntı: ${secret}`);
assert.equal(fake.state.authFailures, 0, "tüm GlitchTip çağrıları bearer taşır");
assert.ok(fake.state.calls.every((c) => !/redirect/.test(c.path)));
// başlık/gövde içeren hata nesnesi yok
await assert.rejects(() => createGlitchTipClient({ adminUrl: fake.url, botToken: "wrong" }).createOrganization("x"), (e) => e.name === "GlitchTipError" && e.kind === "upstream" && !e.message.includes("wrong") && !e.message.includes(fake.url));
console.log("✓ gizlilik: token/adres/başlık loglanmaz");

server.close(); fake.closeAllConnections(); await fake.close();
console.log("error-tracking smoke: tamam");

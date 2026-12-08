import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import postgres from "postgres";
// Gerçek PostgreSQL'e karşı (db/229): SECURITY DEFINER fonksiyonları, RLS ve gerçek findService ile uçtan uca; GlitchTip sahtedir.
// Yalnız NODE_ENV=test ve loopback veritabanında çalışır.
const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const { default: sql } = await import("../../config/db.js");
const { findService } = await import("../services.js");
const { withUser } = await import("../db-context.js");
const { createErrorTrackingRuntime, createErrorTrackingRouter, createAlertHandler, createAlertLimiter } = await import("./index.js");
const { startFakeGlitchTip } = await import("./fake-glitchtip.mjs");

const common = { host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, onnotice: () => {} };
const owner = postgres({ ...common, username: env.DB_OWNER_USER ?? env.DB_OWNER, password: env.DB_OWNER_PASSWORD });
const tag = crypto.randomUUID().slice(0, 6);
const userIds = [];
const fake = await startFakeGlitchTip({ token: "bot-token-for-tests" });
const runtime = createErrorTrackingRuntime({ sql, env: {
  GLITCHTIP_ADMIN_URL: fake.url, GLITCHTIP_BOT_TOKEN: "bot-token-for-tests", GLITCHTIP_ALERT_WEBHOOK_TOKEN: "hook-token-0123456789abcdef", GLITCHTIP_PUBLIC_HOST: "gt.example.test",
}, logger: { warn() {}, error() {}, log() {} } });
assert.equal(runtime.config.enabled, true);

async function seed(label, { plan = "container-standard", trial = false, price = 29, status = "ACTIVE", endsInDays = null, lang = "tr" } = {}) {
  const email = `${label}-${tag}@et-${tag}.dev`;
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,preferred_language)
    VALUES(${email},'x',${`Ada ${label}`},'user','ACTIVE',true,${lang}) RETURNING id`;
  userIds.push(u.id);
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,unit_price,app_quota,memory_mb,is_trial,currency,period_ends_at,started_at,label)
    VALUES(${u.id},${plan},${status},${price},3,1024,${trial},'TRY',${endsInDays === null ? null : owner`NOW() + make_interval(days => ${endsInDays})`},NOW() - INTERVAL '2 days',${`Proje ${label}`}) RETURNING id`;
  return { userId: u.id, serviceId: s.id, email };
}

const passthrough = (_r, _s, n) => n();
const app = express();
app.use(express.json());
app.use((req, _res, next) => { if (req.headers["x-test-user"]) req.user = { id: req.headers["x-test-user"] }; next(); });
app.use("/api", createErrorTrackingRouter({
  requireAuth: (req, res, next) => (req.user ? next() : res.status(401).json({})), findService, resourceUserId: (req) => req.user.id,
  service: runtime.service, store: runtime.store, config: runtime.config, limiters: { create: passthrough, mutate: passthrough, read: passthrough },
}));
const sent = [];
app.post("/internal/glitchtip-alerts/:token", createAlertHandler({ config: runtime.config, store: runtime.store, limiter: createAlertLimiter({ redis: null }), send: async (m) => { sent.push(m); }, logger: { warn() {} } }));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${server.address().port}`;
const call = async (method, path, user, body) => {
  const res = await fetch(`${api}${path}`, { method, headers: { "content-type": "application/json", "x-test-user": user }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};

try {
  const a = await seed("alice");
  const b = await seed("bob", { plan: "container-pro", price: 99 });
  const freeSvc = await seed("free", { plan: "container-free", price: 0 });
  const trialSvc = await seed("trial", { plan: "container-basic", trial: true, price: 0, endsInDays: 10 });
  const endedSvc = await seed("ended", { plan: "container-basic", trial: true, price: 0, endsInDays: -1 });

  // ---- tablo ve fonksiyonlar yalnız sunucu oturumundan
  await assert.rejects(() => sql`SELECT * FROM service_error_tracking`, /permission denied/);
  await assert.rejects(() => sql`SELECT * FROM error_tracking_pending_deletes`, /permission denied/);
  await assert.rejects(() => withUser(a.userId, (tx) => tx`SELECT * FROM error_tracking_get(${a.serviceId}::uuid)`), /ERROR_TRACKING_SERVER_ONLY/);
  await assert.rejects(() => withUser(a.userId, (tx) => tx`SELECT error_tracking_delete(${a.serviceId}::uuid)`), /ERROR_TRACKING_SERVER_ONLY/);
  await assert.rejects(() => withUser(a.userId, (tx) => tx`SELECT * FROM error_tracking_lookup_project('x','y')`), /ERROR_TRACKING_SERVER_ONLY/);

  // ---- uygunluk ve etkinleştirme (gerçek findService + RLS)
  assert.equal((await call("POST", `/api/services/${freeSvc.serviceId}/error-tracking`, freeSvc.userId)).body.reason, "free_plan");
  assert.equal((await call("POST", `/api/services/${endedSvc.serviceId}/error-tracking`, endedSvc.userId)).body.reason, "trial_ended");
  assert.equal((await call("GET", `/api/services/${trialSvc.serviceId}/error-tracking`, trialSvc.userId)).body.eligible, true);
  let r = await call("POST", `/api/services/${a.serviceId}/error-tracking`, a.userId);
  assert.equal(r.status, 201); assert.equal(r.body.ingestRateLimit.count, 5000);
  r = await call("POST", `/api/services/${a.serviceId}/error-tracking`, a.userId); assert.equal(r.status, 200);
  assert.equal((await call("POST", `/api/services/${trialSvc.serviceId}/error-tracking`, trialSvc.userId)).body.ingestRateLimit.count, 1000);
  assert.equal((await call("POST", `/api/services/${b.serviceId}/error-tracking`, b.userId)).body.ingestRateLimit.count, 20000);
  assert.equal(fake.state.orgs.size, 3);
  // kiracılar arası
  assert.equal((await call("GET", `/api/services/${a.serviceId}/error-tracking`, b.userId)).status, 404);
  assert.equal((await call("DELETE", `/api/services/${a.serviceId}/error-tracking`, b.userId)).status, 404);
  assert.equal(fake.state.orgs.size, 3);

  // ---- uyarı: sahip e-postası ve dili DB'den
  const rowA = await runtime.store.get(a.serviceId);
  const hookRes = await fetch(`${api}/internal/glitchtip-alerts/hook-token-0123456789abcdef`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ attachments: [{ title: "Boom", title_link: `https://g/${rowA.org_slug}/issues/1`, fields: [{ title: "Project", value: rowA.project_slug }] }] }) });
  assert.equal(hookRes.status, 200);
  assert.equal(sent.length, 1); assert.equal(sent[0].to, a.email); assert.equal(sent[0].lang, "tr"); assert.equal(sent[0].serviceId, a.serviceId);

  // ---- uzlaştırma: deneme bitti → askı → geri; SQL aday fonksiyonu gerçek planlarla
  await owner`UPDATE services SET period_ends_at = NOW() - INTERVAL '1 hour' WHERE id = ${trialSvc.serviceId}`;
  let st = await runtime.reconcile();
  assert.equal(st.suspended, 1, JSON.stringify(st));
  const rowT = await runtime.store.get(trialSvc.serviceId);
  assert.equal(rowT.status, "suspended"); assert.ok(rowT.suspended_at);
  assert.equal(fake.findProject(rowT.org_slug, rowT.project_slug).eventThrottleRate, 100, "askıda: proje %100 kısıtlı, ingest reddedilir");
  await owner`UPDATE services SET is_trial = false, unit_price = 7, period_ends_at = NULL WHERE id = ${trialSvc.serviceId}`;
  st = await runtime.reconcile(); assert.equal(st.resumed, 1);
  assert.equal((await runtime.store.get(trialSvc.serviceId)).status, "active");
  assert.equal(fake.findProject(rowT.org_slug, rowT.project_slug).eventThrottleRate, 0);
  // 30 gün askıda → silinir
  await owner`UPDATE services SET plan_id = 'container-free', unit_price = 0 WHERE id = ${trialSvc.serviceId}`;
  await runtime.reconcile();
  assert.equal((await runtime.store.get(trialSvc.serviceId)).status, "suspended");
  await owner`UPDATE service_error_tracking SET suspended_at = NOW() - INTERVAL '31 days' WHERE service_id = ${trialSvc.serviceId}`;
  await runtime.reconcile();
  assert.equal(await runtime.store.get(trialSvc.serviceId), null); assert.ok(!fake.state.orgs.has(rowT.org_slug));
  assert.equal((await owner`SELECT count(*)::int AS n FROM error_tracking_pending_deletes`)[0].n, 0, "kuyruk temiz");

  // ---- kapatma
  assert.equal((await call("DELETE", `/api/services/${b.serviceId}/error-tracking`, b.userId)).status, 204);
  assert.equal(await runtime.store.get(b.serviceId), null);

  // ---- hizmet satırı silinirse (CASCADE) organizasyon silme kuyruğuna girer, uzlaştırma siler
  const orgA = rowA.org_slug;
  await owner`DELETE FROM services WHERE id = ${a.serviceId}`;
  assert.deepEqual((await owner`SELECT org_slug FROM error_tracking_pending_deletes`).map((x) => x.org_slug), [orgA]);
  await runtime.reconcile();
  assert.ok(!fake.state.orgs.has(orgA)); assert.equal((await owner`SELECT count(*)::int AS n FROM error_tracking_pending_deletes`)[0].n, 0);

  // ---- TERMINATED hizmet
  const c = await seed("carol");
  await call("POST", `/api/services/${c.serviceId}/error-tracking`, c.userId);
  const orgC = (await runtime.store.get(c.serviceId)).org_slug;
  await owner`UPDATE services SET status = 'TERMINATED' WHERE id = ${c.serviceId}`;
  await runtime.reconcile();
  assert.equal(await runtime.store.get(c.serviceId), null); assert.ok(!fake.state.orgs.has(orgC));
  console.log("error-tracking integration: tamam");
} finally {
  for (const id of userIds) await owner`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  server.close(); fake.closeAllConnections(); await fake.close();
  await owner`DELETE FROM error_tracking_pending_deletes`.catch(() => {});
  await owner.end(); await sql.end();
}

/**
 * Coolify dayanıklılığı: jitter'lı tekrar deneme, çağrı türüne göre zaman aşımı,
 * single-flight + stale-if-error önbellek, devre kesici, 503/Retry-After eşlemesi
 * ve yönetici e-postası tekilleştirme. Ağ yok; fetch sahte.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const child = `
import assert from "node:assert/strict";
process.env.COOLIFY_URL = "http://coolify.test";
process.env.COOLIFY_TOKEN = "t";
process.env.COOLIFY_SERVER_UUID = "s";
const calls = [];
let script = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init.method, timeout: init.signal ? true : false });
  const step = script.shift() ?? { status: 200, body: { ok: true } };
  if (step.throw) throw new Error(step.throw);
  return new Response(JSON.stringify(step.body ?? {}), { status: step.status, headers: step.headers ?? {} });
};
const coolify = await import("./coolify.js");
const { coolifyErrorResponse } = await import("./coolify-error.js");
const sleeps = [];
coolify.resilience.sleep = async (ms) => { sleeps.push(ms); };
coolify.resilience.random = () => 0.5;
const reset = () => { calls.length = 0; sleeps.length = 0; script = []; coolify.resetResilienceState(); };
const scenario = process.env.SCENARIO;

if (scenario === "retry") {
  script = [{ status: 503, body: {} }, { status: 502, body: {} }, { status: 200, body: { uuid: "a" } }];
  assert.deepEqual(await coolify.getApplication("a"), { uuid: "a" });
  assert.equal(calls.length, 3);
  assert.equal(sleeps.length, 2);
  // jitter: [exp/2, exp], artan
  assert.ok(sleeps[0] >= 125 && sleeps[0] <= 250, String(sleeps[0]));
  assert.ok(sleeps[1] >= 250 && sleeps[1] <= 500, String(sleeps[1]));
  reset();
  // Sınırlı: 3 denemeden sonra pes eder, hata geçici sayılır.
  script = [{ status: 503 }, { status: 503 }, { status: 503 }, { status: 200 }];
  await assert.rejects(() => coolify.getApplication("a"), (e) => e.status === 503 && coolify.isTransientCoolifyError(e));
  assert.equal(calls.length, 3);
  reset();
  // Ağ hatası (status 0) tekrar denenir.
  script = [{ throw: "ECONNRESET" }, { status: 200, body: { uuid: "a" } }];
  assert.deepEqual(await coolify.getApplication("a"), { uuid: "a" });
  assert.equal(calls.length, 2);
  reset();
  // Retry-After en az o kadar bekletir.
  script = [{ status: 429, headers: { "Retry-After": "2" } }, { status: 200 }];
  await coolify.getApplication("a");
  assert.ok(sleeps[0] >= 2000);
} else if (scenario === "no-replay") {
  // 404 ve 4xx tekrar denenmez.
  script = [{ status: 404, body: { message: "yok" } }, { status: 200 }];
  await assert.rejects(() => coolify.getApplication("a"), (e) => e.status === 404);
  assert.equal(calls.length, 1);
  reset();
  // Yazma asla tekrar oynatılmaz.
  script = [{ status: 503 }, { status: 200 }];
  await assert.rejects(() => coolify.deletePrivateKey("a"), (e) => e.status === 503);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "DELETE");
} else if (scenario === "cache") {
  const deployments = [{ deployment_uuid: "d1", status: "finished" }];
  script = [{ status: 200, body: deployments }];
  // Eşzamanlı aynı okuma tek istekte birleşir.
  const [a, b] = await Promise.all([coolify.listApplicationDeployments("app"), coolify.listApplicationDeployments("app")]);
  assert.deepEqual(a, deployments); assert.deepEqual(b, deployments);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/deployments/applications/app"));
  // Sayfa parametresi ayrı anahtar.
  script = [{ status: 200, body: [] }];
  await coolify.listApplicationDeployments("app", { skip: 0, take: 3 });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.endsWith("?skip=0&take=3"));
  // Yazma önbelleği temizler.
  script = [{ status: 200, body: {} }, { status: 200, body: deployments }];
  await coolify.deletePrivateKey("app");
  await coolify.listApplicationDeployments("app");
  assert.equal(calls.length, 4);
  reset();
  // stale-if-error: TTL geçince Coolify 503 verse de son iyi rollback listesi döner.
  let clock = 1_000_000;
  coolify.resilience.now = () => clock;
  script = [{ status: 200, body: { images: [{ commit: "abc" }] } }];
  const fresh = await coolify.listApplicationRollbackImages("app");
  clock += 60_000; // TTL (30 sn) geçti, stale penceresi (60 dk) içinde
  script = [{ status: 503 }, { status: 503 }, { status: 503 }];
  const stale = await coolify.listApplicationRollbackImages("app");
  assert.deepEqual(stale, fresh);
  reset();
  clock = 5_000_000;
  script = [{ status: 200, body: { images: [] } }];
  await coolify.listApplicationRollbackImages("app");
  clock += 61 * 60_000; // stale penceresi (60 dk) de geçti: hata yüzeye çıkar
  script = [{ status: 503 }, { status: 503 }, { status: 503 }];
  await assert.rejects(() => coolify.listApplicationRollbackImages("app"), (e) => e.status === 503);
  // Kalıcı hata (404) asla stale ile maskelenmez.
  reset();
  clock = 9_000_000;
  script = [{ status: 200, body: { images: [1] } }];
  await coolify.listApplicationRollbackImages("app");
  clock += 60_000;
  script = [{ status: 404, body: { message: "yok" } }];
  await assert.rejects(() => coolify.listApplicationRollbackImages("app"), (e) => e.status === 404);
} else if (scenario === "breaker") {
  coolify.resilience.readAttempts = 1;
  let clock = 1000;
  coolify.resilience.now = () => clock;
  script = Array.from({ length: coolify.resilience.breakerThreshold }, () => ({ status: 503 }));
  for (let i = 0; i < coolify.resilience.breakerThreshold; i++) {
    await assert.rejects(() => coolify.getApplication("a" + i), (e) => e.status === 503);
  }
  const before = calls.length;
  // Devre açık: sağlayıcıya gitmeden 503 + retryAfter.
  await assert.rejects(() => coolify.getApplication("x"), (e) => e.status === 503 && e.retryAfterSeconds >= 1);
  assert.equal(calls.length, before);
  // Yazmalar kesilmez.
  script = [{ status: 200, body: {} }];
  await coolify.deletePrivateKey("x");
  // Süre dolunca yarı açık: deneme gider.
  clock += coolify.resilience.breakerOpenMs + 1;
  script = [{ status: 200, body: { uuid: "x" } }];
  assert.deepEqual(await coolify.getApplication("x"), { uuid: "x" });
} else if (scenario === "slow-rollback-images") {
  // Coolify bu uçta sunucudaki TÜM imajlar için "docker images" çalıştırır (yükte 90+ sn).
  // Tekrar denemek sunucuya yeni bir docker images daha bindirir: tek deneme, devre kesiciye sayılmaz.
  coolify.resilience.readAttempts = 3;
  script = [{ throw: "The operation was aborted due to timeout" }, { status: 200, body: { images: [] } }];
  await assert.rejects(() => coolify.listApplicationRollbackImages("app"), (e) => e.status === 0);
  assert.equal(calls.length, 1);
  assert.equal(sleeps.length, 0);
  reset();
  let clock = 1000;
  coolify.resilience.now = () => clock;
  for (let i = 0; i < coolify.resilience.breakerThreshold + 2; i++) {
    script = [{ throw: "timeout" }];
    await assert.rejects(() => coolify.listApplicationRollbackImages("app" + i), (e) => e.status === 0);
  }
  // Diğer okumalar devre kesiciye takılmaz.
  script = [{ status: 200, body: { uuid: "a" } }];
  assert.deepEqual(await coolify.getApplication("a"), { uuid: "a" });
  reset();
  // Başka bir müşterinin yazması stale yedeği silmez: taze okuma sağlayıcıya gider, hata olursa son iyi liste döner.
  clock = 2_000_000;
  script = [{ status: 200, body: { images: [{ tag: "abc1234" }] } }];
  const good = await coolify.listApplicationRollbackImages("app");
  script = [{ status: 200, body: {} }];
  await coolify.deletePrivateKey("other");
  script = [{ throw: "timeout" }];
  assert.deepEqual(await coolify.listApplicationRollbackImages("app"), good);
  assert.equal(calls.length, 3); // yazmadan sonra önbellek taze sayılmadı, sağlayıcıya gidildi
} else if (scenario === "http-mapping") {
  const transient = new coolify.CoolifyError(0, "Coolify'a ulaşılamadı: timeout");
  const r = coolifyErrorResponse(transient);
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "DEPLOY_ENGINE_UNAVAILABLE");
  assert.equal(r.body.transient, true);
  assert.ok(Number(r.headers["Retry-After"]) >= 5);
  assert.equal(coolifyErrorResponse(new coolify.CoolifyError(429, "x", null, { retryAfterSeconds: 20 })).headers["Retry-After"], "20");
  assert.equal(coolifyErrorResponse(new coolify.CoolifyError(504, "x", null, { retryAfterSeconds: 9999 })).headers["Retry-After"], "60");
  // Kalıcı sağlayıcı hataları eskisi gibi 502.
  const hard = coolifyErrorResponse(new coolify.CoolifyError(500, "boom"));
  assert.equal(hard.status, 502);
  assert.equal(hard.body.code, "DEPLOY_ENGINE_UNAVAILABLE");
  assert.equal(coolifyErrorResponse(new coolify.CoolifyError(422, "bad")).status, 502);
  const db = coolifyErrorResponse(transient, { unavailableCode: "DATABASE_BACKEND_UNAVAILABLE" });
  assert.equal(db.body.code, "DATABASE_BACKEND_UNAVAILABLE");
}
console.log("ok " + scenario);
`;

const run = (scenario) => spawnSync(process.execPath, ["--input-type=module", "-e", child], {
  cwd: fileURLToPath(new URL(".", import.meta.url)),
  env: { ...process.env, SCENARIO: scenario, COOLIFY_TOKEN_FALLBACK: "" },
  encoding: "utf8",
});
for (const scenario of ["retry", "no-replay", "cache", "breaker", "slow-rollback-images", "http-mapping"]) {
  const result = run(scenario);
  assert.equal(result.status, 0, `${scenario}: ${result.stderr || result.stdout}`);
}

// Yönetici e-postası tekilleştirme (sahte Redis, NX/EX semantiği).
const { shouldSendAdminAlert, alertDedupeKey, ALERT_DEDUPE_SECONDS } = await import("./admin-alert-dedupe.js");
const store = new Map();
const redis = { async set(key, value, opts) { if (opts.NX && store.has(key)) return null; store.set(key, opts.EX); return "OK"; } };
assert.equal(ALERT_DEDUPE_SECONDS, 900);
assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_ENGINE_UNAVAILABLE", "11111111-1111-4111-8111-111111111111"), true);
assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_ENGINE_UNAVAILABLE", "11111111-1111-4111-8111-111111111111"), false);
// Sağlayıcı geneli kod: başka hizmet de aynı pencereyi paylaşır.
assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_ENGINE_UNAVAILABLE", "22222222-2222-4222-8222-222222222222"), false);
assert.equal(alertDedupeKey("DEPLOY_ENGINE_UNAVAILABLE", "a"), alertDedupeKey("DEPLOY_ENGINE_UNAVAILABLE", "b"));
// Hizmete özgü kod: hizmet başına ayrı.
assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_FAILED", "11111111-1111-4111-8111-111111111111"), true);
assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_FAILED", "22222222-2222-4222-8222-222222222222"), true);
assert.equal(await shouldSendAdminAlert(redis, "DEPLOY_FAILED", "22222222-2222-4222-8222-222222222222"), false);
assert.equal(store.get(alertDedupeKey("DEPLOY_FAILED", "11111111-1111-4111-8111-111111111111")), 900);
// İzleme servisi: tüm hizmetler tek anahtarı paylaşır, pencere 6 saat; diğer kodlar 15 dk kalır.
assert.equal(await shouldSendAdminAlert(redis, "RESOURCE_MONITOR_UNAVAILABLE", "11111111-1111-4111-8111-111111111111"), true);
assert.equal(await shouldSendAdminAlert(redis, "RESOURCE_MONITOR_UNAVAILABLE", "22222222-2222-4222-8222-222222222222"), false);
assert.equal(store.get(alertDedupeKey("RESOURCE_MONITOR_UNAVAILABLE", "11111111-1111-4111-8111-111111111111")), 21600);
assert.equal(store.get(alertDedupeKey("DEPLOY_ENGINE_UNAVAILABLE", "x")), 900);
// Redis çökerse süreç içi yedek: yine tekilleştirir.
const broken = { async set() { throw new Error("redis down"); } };
let t = 1_000;
assert.equal(await shouldSendAdminAlert(broken, "X_CODE", "s", { now: () => t }), true);
assert.equal(await shouldSendAdminAlert(broken, "X_CODE", "s", { now: () => t + 1000 }), false);
assert.equal(await shouldSendAdminAlert(broken, "X_CODE", "s", { now: () => t + 901_000 }), true);
assert.equal(await shouldSendAdminAlert(broken, "RESOURCE_MONITOR_UNAVAILABLE", "a", { now: () => t }), true);
assert.equal(await shouldSendAdminAlert(broken, "RESOURCE_MONITOR_UNAVAILABLE", "b", { now: () => t + 3_600_000 }), false);
assert.equal(await shouldSendAdminAlert(broken, "RESOURCE_MONITOR_UNAVAILABLE", "b", { now: () => t + 21_601_000 }), true);

console.log("coolify-resilience smoke ok");

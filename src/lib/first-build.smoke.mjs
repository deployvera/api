import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startFirstBuild, firstBuildFailureCode, firstBuildNeedsReason } from "./first-build.js";

const quiet = { warn() {} };
const created = { id: "dep-1", status: "QUEUED", domain: "app.example.test" };

// Başarılı başlatma: derleme isteği gider ve güncel kayıt döner.
{
  const calls = [];
  const result = await startFirstBuild("user-1", created, async (userId, id) => {
    calls.push([userId, id]);
    return { id, status: "BUILDING" };
  }, quiet);
  assert.deepEqual(calls, [["user-1", "dep-1"]]);
  assert.equal(result.buildStarted, true);
  assert.equal(result.deployment.status, "BUILDING");
  assert.equal(result.deployment.domain, "app.example.test", "oluşturma yanıtındaki alanlar korunur");
}

// Başarısız başlatma: oluşturma bozulmaz, panel yeniden deneyebilsin diye kod döner.
{
  const failure = Object.assign(new Error("busy"), { code: "BUILD_IN_PROGRESS" });
  const result = await startFirstBuild("user-1", created, async () => { throw failure; }, quiet);
  assert.equal(result.buildStarted, false);
  assert.equal(result.buildStartError, "BUILD_IN_PROGRESS");
  assert.equal(result.deployment, created);
}

// Kodsuz hata da yutulmaz, günlüğe yazılır.
{
  const warnings = [];
  const result = await startFirstBuild("user-1", created, async () => { throw new Error("coolify down"); }, { warn: (m) => warnings.push(m) });
  assert.equal(result.buildStartError, null);
  assert.match(warnings[0], /coolify down/);
}

// Engellenen ilk derleme QUEUED kalmaz: nedeniyle işaretlenir (kuyrukta "Sırada" görünmesin).
{
  const marks = [];
  const blocked = Object.assign(new Error("policy"), { code: "DEPLOYMENT_POLICY_BLOCKED", rule: "ABUSE_PROXY_NAME_FREE_PLAN" });
  const result = await startFirstBuild("user-1", created, async () => { throw blocked; }, quiet,
    async (userId, id, error) => { marks.push([userId, id, firstBuildFailureCode(error)]); return { ...created, status: "STOPPED" }; });
  assert.deepEqual(marks, [["user-1", "dep-1", "DEPLOYMENT_POLICY_BLOCKED:ABUSE_PROXY_NAME_FREE_PLAN"]]);
  assert.equal(result.deployment.status, "STOPPED");
  assert.equal(result.buildStartError, "DEPLOYMENT_POLICY_BLOCKED");
  // Sürmekte olan derleme işaretlenmez.
  const busy = [];
  await startFirstBuild("user-1", created, async () => { throw Object.assign(new Error("busy"), { code: "BUILD_IN_PROGRESS" }); }, quiet, async () => busy.push(1));
  assert.equal(busy.length, 0);
  // İşaretleme hatası oluşturmayı bozmaz.
  const r2 = await startFirstBuild("user-1", created, async () => { throw blocked; }, quiet, async () => { throw new Error("db"); });
  assert.equal(r2.deployment, created);
  assert.equal(firstBuildFailureCode(Object.assign(new Error(), { code: "DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE" })), "FIRST_BUILD_NOT_STARTED:DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE");
  assert.equal(firstBuildFailureCode(new Error("x")), "FIRST_BUILD_NOT_STARTED:");
  assert.equal(firstBuildFailureCode({ code: "bad code; drop" }), "FIRST_BUILD_NOT_STARTED:");
  // Karantina satırı önce STOPPED yapar; nedeni yine yazılmalı, var olan neden ezilmemeli.
  const locked = { status: "STOPPED", quarantined_at: "2026-12-24T05:26:31Z", last_error: null, latest_build: null };
  assert.equal(firstBuildNeedsReason(locked), true);
  assert.equal(firstBuildNeedsReason({ ...locked, last_error: "RUNTIME_PROXY_TUNNEL" }), false);
  assert.equal(firstBuildNeedsReason({ ...locked, quarantined_at: null }), false, "elle durdurulan uygulama");
  assert.equal(firstBuildNeedsReason({ status: "QUEUED", latest_build: null }), true);
  assert.equal(firstBuildNeedsReason({ status: "QUEUED", latest_build: { id: "1" } }), false);
}

// Müşterinin oluşturma rotası ilk derlemeyi sunucuda başlatır.
const source = appSource;
const route = source.match(/router\.post\("\/services\/:id\/deployments"[\s\S]*?\n\}\);/)?.[0] ?? "";
assert.ok(route, "oluşturma rotası bulunmalı");
assert.match(route, /startFirstBuild\(resourceUserId\(req\), deployment, runDeploy, console, markFirstBuildNotStarted\)/);
assert.match(route, /buildStarted/);

console.log("first-build smoke ok");

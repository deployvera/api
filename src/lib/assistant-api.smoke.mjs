import assert from "node:assert/strict";
import express from "express";

const { generateToken, makeRequireAssistantToken } = await import("./assistant-tokens.js");
const { redactForAssistant } = await import("./assistant-redaction.js");
const { sanitizeBuildLog } = await import("./build-log-sanitizer.js");
const { platformSideFailure, assistantFailure, MAX_FAILURE_LOOKUPS } = await import("./assistant-failure.js");
const { makeAssistantApi, boundedLog, toEnvKeys, toProject, repositoryName, toCommitStatus, MAX_LOG_BYTES } = await import("./assistant-api.js");

const silent = { error() {} };
const USER_ID = "11111111-1111-4111-8111-111111111111";
const OWN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UNLISTED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FOREIGN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = Date.parse("2026-11-11T12:00:00Z");
const SECRET_VALUE = "s3cr3t-value-that-must-never-appear";

const row = (id, over = {}) => ({
  id, name: `proje-${id.slice(0, 4)}`, status: "LIVE", build_pack: "nixpacks", domain: "app-x.apps.example.test",
  custom_domain: null, repo_url: "https://x-access-token:ghp_SECRET@github.com/acme/site.git", branch: "main",
  source_provider: "GITHUB", coolify_resource_kind: "APPLICATION", coolify_app_uuid: "coolify-internal-uuid",
  last_deployed_at: new Date(NOW), updated_at: new Date(NOW), plan_id: "container-basic",
  plan_name: { tr: "Başlangıç", en: "Starter" }, cpu_limit: "1.00", memory_mb: 1024, disk_gb: 5, app_quota: 3,
  // Bunlar yanıta GİRMEMELİ:
  repo_secret: "leak-1", source_webhook_secret_hash: "leak-2", user_id: USER_ID, ...over,
});

// build-1..5 başarısız (ilk 3 hesaplanır, 4. ve 5. "not_computed"), build-3 platform tarafı.
const BUILD_STATUS = { 1: "failed", 2: "error", 3: "failed", 4: "failed", 5: "failed" };
const FAILED_LOGS = {
  "build-1": "#7 Type error: bad\nDATABASE_PASSWORD=hunter2hunter2 gizli-metin-sızmamalı",
  "build-2": JSON.stringify([{ output: "Cannot find module 'express'" }]),
  "build-3": 'cgroup-parent for systemd cgroup should be a valid slice named as "xxx.slice"\nnpm ERR! code ERESOLVE',
};
const calls = [];
let scanRow = null;
let stackLog = null;
const data = {
  async latestScan(userId, id) { calls.push(["latestScan", userId, id]); return scanRow; },
  async listProjects(userId, ids) { calls.push(["listProjects", userId, ids]); return ids.filter((id) => id === OWN).map((id) => row(id)); },
  async getProject(userId, id) { calls.push(["getProject", userId, id]); return id === OWN ? row(id) : null; },
  async listBuilds(userId, id, take) {
    calls.push(["listBuilds", id, take]);
    return Array.from({ length: 30 }, (_, i) => ({
      id: `build-${i}`, status: BUILD_STATUS[i] ?? "finished", commit: "abc1234", commitMessage: "fix: db postgres://u:p4ss@db.internal/app", startedAt: new Date(NOW), finishedAt: new Date(NOW + 1000),
      trigger: "PUSH", failureDiagnosis: { leak: true }, forceRebuild: true, durationSeconds: 1,
    }));
  },
  async getBuild(_userId, id, buildId) {
    calls.push(["getBuild", id, buildId]);
    if (buildId === "missing-build") throw Object.assign(new Error("x"), { code: "BUILD_NOT_FOUND" });
    if (buildId === "build-0" && stackLog) return { id: buildId, status: "finished", log: stackLog };
    if (FAILED_LOGS[buildId]) return { id: buildId, status: BUILD_STATUS[Number(buildId.slice(6))], log: FAILED_LOGS[buildId] };
    const lines = Array.from({ length: 500 }, (_, i) => `satır ${i}`);
    lines.push("DATABASE_PASSWORD=hunter2hunter2", "git clone https://user:tok3n@github.com/a/b");
    return { id: buildId, log: lines.join("\n"), failureDiagnosis: { leak: true } };
  },
  async runtimeLogs(_userId, id, lines) {
    calls.push(["runtimeLogs", id, lines]);
    return Array.from({ length: 1000 }, (_, i) => `log ${i}`).concat("Authorization: Bearer abc.def.ghi").join("\n");
  },
  async listEnv(project) {
    calls.push(["listEnv", project.coolify_app_uuid]);
    return [
      { uuid: "e1", key: "DATABASE_URL", value: SECRET_VALUE, is_preview: false, updated_at: "2026-11-01T00:00:00Z", is_literal: true },
      { uuid: "e2", key: "EMPTY_ONE", value: "", is_preview: false },
      { uuid: "e3", key: "NULL_ONE", value: null, is_preview: false },
      { uuid: "e4", key: "PREVIEW_ONLY", value: SECRET_VALUE, is_preview: true },
    ];
  },
  async commitStatus(userId, id) {
    calls.push(["commitStatus", userId, id]);
    return { state: "behind", latest: "ABCDEF1234567890ABCDEF1234567890ABCDEF12", deployed: "1234567", branch: "main", sourceError: null,
      checkedAt: new Date(NOW).toISOString(), commitMessage: "postgres://u:p4ss@db", author: "leak@example.test" };
  },
  async usage(_userId, range) {
    calls.push(["usage", range]);
    if (range === "99y") throw Object.assign(new Error("bad"), { code: "RESOURCE_RANGE_INVALID" });
    const point = { at: new Date(NOW).toISOString(), cpuPercent: 1.5, memoryMb: 100, secret: "leak" };
    return {
      range, intervalMinutes: 1, latestAt: new Date(NOW).toISOString(), stale: false, cpuCount: 8, hostSecret: "leak",
      services: [{ id: "svc", label: "diğer hizmet" }],
      resources: [
        { id: OWN, name: "own", status: "LIVE", current: point, timeline: [point], averageCpuPercent: 1, averageMemoryMb: 90, peakCpuPercent: 3, peakMemoryMb: 120 },
        { id: UNLISTED, name: "başka proje", status: "LIVE", current: point, timeline: [point] },
      ],
    };
  },
};

// platformSideFailure: üç platform deseni; müşteri kaynaklı hatalar "user" kalır.
assert.equal(platformSideFailure('Error response: cgroup-parent for systemd cgroup should be a valid slice named as "xxx.slice"'), true);
assert.equal(platformSideFailure("Found orphan containers (a-1) for this project.\nError: Failed to start container abc"), true);
assert.equal(platformSideFailure("Illuminate\\Contracts\\Encryption\\DecryptException: The payload is invalid."), true);
assert.equal(platformSideFailure([{ output: "DecryptException" }]), true);
assert.equal(platformSideFailure("Type error: x is not defined"), false);
assert.equal(platformSideFailure("Found orphan containers only, nothing else"), false);
assert.equal(platformSideFailure(null), false);
assert.deepEqual(assistantFailure("DecryptException"), { reason: "unknown", confidence: "possible", side: "platform" });
assert.deepEqual(assistantFailure(""), { reason: "unknown", confidence: "possible", side: "user" });

const live = generateToken();
const records = new Map([[live.hash, {
  token_id: "tok", user_id: USER_ID, expires_at: new Date(NOW + 3_600_000), revoked_at: null, last_used_at: new Date(NOW),
  user_status: "ACTIVE", user_role: "user", allow_logs: true, deployment_ids: [OWN, UNLISTED],
}]]);
const noLogs = generateToken();
records.set(noLogs.hash, { ...records.get(live.hash), token_id: "tok-nologs", allow_logs: false });
const store = { async authenticate(hash) { return records.get(hash) ?? null; }, async touch() {} };
const pass = (_req, _res, next) => next();
let limited = false;

function buildApp({ tokenLimiter = pass } = {}) {
  const app = express();
  app.use((req, res, next) => { res.set("Access-Control-Allow-Origin", "https://panel.example.test"); res.set("Access-Control-Allow-Credentials", "true"); next(); });
  app.use("/api/assistant/v1", makeAssistantApi({
    data, requireAssistantToken: makeRequireAssistantToken({ store, now: () => NOW, logger: silent }),
    preAuthLimiter: pass, tokenLimiter, logger: silent,
  }));
  return app;
}

async function serve(app, run) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try { return await run(`http://127.0.0.1:${server.address().port}/api/assistant/v1`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const auth = { authorization: `Bearer ${live.token}` };

await serve(buildApp(), async (base) => {
  const get = async (path, headers = auth) => {
    const response = await fetch(`${base}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : null, headers: response.headers };
  };

  // ------------------------------------------------------------- kimlik
  assert.equal((await get("/projects", {})).status, 401);
  assert.equal((await get("/projects", { authorization: "Bearer not-a-token" })).status, 401);

  // --------------------------------------------------------- proje listesi
  const list = await get("/projects");
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.equal(list.headers.get("access-control-allow-origin"), null, "tarayıcı CORS izni yok");
  assert.deepEqual(calls.find((c) => c[0] === "listProjects").slice(1), [USER_ID, [OWN, UNLISTED]]);
  assert.equal(list.json.projects.length, 1, "sahiplik doğrulanmayan (unlisted->başkasına ait) kimlik listede yok");
  const project = list.json.projects[0];
  assert.deepEqual(Object.keys(project).sort(), ["domains", "framework", "id", "lastDeployedAt", "name", "plan", "repo", "status", "type", "updatedAt", "url"]);
  assert.deepEqual(project.repo, { provider: "GITHUB", name: "acme/site", branch: "main" });
  assert.deepEqual(project.plan, { id: "container-basic", name: "Starter", cpuLimit: 1, memoryMb: 1024, diskGb: 5, appQuota: 3 });
  assert.equal(project.url, "https://app-x.apps.example.test");
  for (const leaked of ["leak-1", "leak-2", "ghp_SECRET", "coolify-internal-uuid", USER_ID, "x-access-token"]) {
    assert.ok(!list.text.includes(leaked), `sızıntı: ${leaked}`);
  }

  // ------------------------------------------------ kapsam: her uçta 404
  const paths = (id) => [
    `/projects/${id}`, `/projects/${id}/builds`, `/projects/${id}/builds/build-1/log`,
    `/projects/${id}/logs`, `/projects/${id}/env-keys`, `/projects/${id}/usage`,
    `/projects/${id}/security`, `/projects/${id}/commit-status`,
  ];
  const before = calls.length;
  for (const id of [UNLISTED, FOREIGN, "not-a-uuid", "00000000-0000-0000-0000-000000000000"]) {
    for (const path of paths(id)) {
      const response = await get(path);
      assert.equal(response.status, 404, `${id} ${path}`);
      assert.equal(response.json.code, "NOT_FOUND");
    }
  }
  // Listede olmayan kimlik için veri katmanına HİÇ gidilmez; listede olup sahip olunmayan (UNLISTED) yalnız sahiplik sorgusuna gider.
  const touched = calls.slice(before).filter((c) => c[0] !== "getProject");
  assert.deepEqual(touched, [], "listelenmeyen/yabancı kimlikte başka hiçbir veri çağrısı yok");
  assert.ok(!calls.slice(before).some((c) => c.includes(FOREIGN)), "listede olmayan kimlik sorguya girmez");

  // ------------------------------------------------ canlı sürüm / dal başı
  const commit = await get(`/projects/${OWN}/commit-status`);
  assert.equal(commit.status, 200);
  assert.deepEqual(commit.json.commitStatus, {
    state: "behind", liveCommit: "1234567", latestCommit: "abcdef1234567890abcdef1234567890abcdef12", branch: "main",
    sourceError: null, checkedAt: new Date(NOW).toISOString(),
  });
  assert.ok(!commit.text.includes("p4ss") && !commit.text.includes("leak@"), "commit mesajı/yazar yanıta girmez");
  assert.deepEqual(calls.findLast((c) => c[0] === "commitStatus"), ["commitStatus", USER_ID, OWN], "jetonun hesabı adına okunur");
  assert.deepEqual(toCommitStatus({ state: "weird", latest: "HEAD", deployed: "<x>", sourceError: "bad code!" }),
    { state: "unknown", liveCommit: null, latestCommit: null, branch: null, sourceError: null, checkedAt: null });

  // ------------------------------------------- günlük yetkisi olmayan jeton
  const limitedAuth = { authorization: `Bearer ${noLogs.token}` };
  const before403 = calls.length;
  for (const path of [`/projects/${OWN}/builds/build-12345/log`, `/projects/${OWN}/logs`]) {
    const denied = await get(path, limitedAuth);
    assert.deepEqual([denied.status, denied.json.code], [403, "ASSISTANT_LOGS_NOT_PERMITTED"], path);
  }
  assert.equal(calls.length, before403, "yetkisiz jeton için günlük verisine hiç gidilmez");
  const noLogBuilds = await get(`/projects/${OWN}/builds`, limitedAuth);
  assert.equal(noLogBuilds.status, 200, "günlük dışı uçlar çalışır");
  assert.equal(noLogBuilds.json.builds.find((b) => b.id === "build-1").failure.reason, "compile", "allowLogs=false jeton da nedeni görür");
  assert.ok(!noLogBuilds.text.includes("gizli-metin") && !noLogBuilds.text.includes("hunter2") && !noLogBuilds.text.includes("slice"), "allowLogs=false: günlük metni sızmaz");
  assert.equal(noLogBuilds.json.builds.length, 10, "varsayılan take");
  assert.equal((await get(`/projects/${OWN}/env-keys`, limitedAuth)).status, 200);

  // ------------------------------------------------------------- derlemeler
  const builds = await get(`/projects/${OWN}/builds?take=999`);
  assert.equal(builds.status, 200);
  assert.equal(calls.findLast((c) => c[0] === "listBuilds")[2], 20, "take 20'ye sınırlanır");
  assert.equal(builds.json.builds.length, 20);
  assert.deepEqual(Object.keys(builds.json.builds[0]).sort(), ["commit", "commitMessage", "failure", "finishedAt", "id", "startedAt", "status", "trigger"]);
  assert.ok(!builds.text.includes("leak") && !builds.text.includes("failureDiagnosis"));
  // --- başarısızlık nedeni: yalnız kod, günlük metni asla
  const byId = Object.fromEntries(builds.json.builds.map((b) => [b.id, b.failure]));
  assert.equal(byId["build-0"], null, "başarılı derlemede failure null");
  assert.deepEqual(byId["build-1"], { reason: "compile", confidence: "detected", side: "user" });
  assert.deepEqual(byId["build-2"], { reason: "missing_module", confidence: "detected", side: "user" });
  assert.deepEqual(byId["build-3"], { reason: "dependencies", confidence: "detected", side: "platform" });
  for (const id of ["build-4", "build-5"]) assert.deepEqual(byId[id], { reason: "unknown", confidence: "not_computed", side: "user" }, "3 üstü: hesaplanmaz");
  assert.equal(MAX_FAILURE_LOOKUPS, 3);
  assert.equal(calls.filter((c) => c[0] === "getBuild" && /^build-[1-5]$/.test(c[2])).length >= 3, true);
  assert.ok(!calls.some((c) => c[0] === "getBuild" && ["build-4", "build-5"].includes(c[2])), "yalnız en yeni 3 başarısız derlemenin günlüğü okunur");
  assert.ok(!builds.text.includes("gizli-metin") && !builds.text.includes("hunter2") && !builds.text.includes("express'") && !builds.text.includes("slice"), "günlük metni yanıtta yok");
  assert.ok(!builds.text.includes("p4ss") && builds.json.builds[0].commitMessage.includes("postgres://[REDACTED]@db.internal/app"), "commit mesajı maskelenir");
  for (const bad of ["take=0", "take=-1", "take=abc", "take=1.5", "take=1&take=2"]) {
    assert.equal((await get(`/projects/${OWN}/builds?${bad}`)).status, 400, bad);
  }

  // ------------------------------------------------------ derleme / çalışma günlüğü
  const buildLog = await get(`/projects/${OWN}/builds/build-12345/log`);
  assert.equal(buildLog.status, 200);
  assert.equal(buildLog.json.buildLog.truncated, true);
  assert.ok(buildLog.json.buildLog.lines <= 200);
  assert.ok(Buffer.byteLength(buildLog.json.buildLog.log) <= MAX_LOG_BYTES);
  assert.ok(buildLog.json.buildLog.log.includes("DATABASE_PASSWORD=[REDACTED]"));
  assert.ok(!buildLog.text.includes("hunter2hunter2") && !buildLog.text.includes("tok3n"), "build logu maskelenir");
  assert.ok(!buildLog.text.includes("failureDiagnosis"));
  assert.equal(buildLog.json.buildLog.failure, null, "başarısız olmayan derlemede failure null");
  const failedLog = await get(`/projects/${OWN}/builds/build-1/log`);
  assert.deepEqual(failedLog.json.buildLog.failure, { reason: "compile", confidence: "detected", side: "user" });
  assert.equal((await get(`/projects/${OWN}/builds/missing-build/log`)).status, 404);
  assert.equal((await get(`/projects/${OWN}/builds/..%2F..%2Fetc/log`)).status, 404);
  assert.equal((await get(`/projects/${OWN}/builds/x/log`)).status, 404, "kısa/biçimsiz derleme kimliği");

  const runtime = await get(`/projects/${OWN}/logs?lines=50`);
  assert.equal(runtime.status, 200);
  assert.equal(calls.findLast((c) => c[0] === "runtimeLogs")[2], 50);
  assert.ok(runtime.json.logs.lines <= 50);
  assert.ok(!runtime.text.includes("abc.def.ghi"), "çalışma günlüğü maskelenir");
  const runtimeMax = await get(`/projects/${OWN}/logs?lines=5000`);
  assert.equal(calls.findLast((c) => c[0] === "runtimeLogs")[2], 200, "lines 200'e sınırlanır");
  assert.ok(runtimeMax.json.logs.lines <= 200);
  assert.equal((await get(`/projects/${OWN}/logs?lines=0`)).status, 400);

  // --------------------------------------------------------------- env anahtarları
  const env = await get(`/projects/${OWN}/env-keys`);
  assert.equal(env.status, 200);
  assert.deepEqual(env.json.envKeys, [
    { key: "DATABASE_URL", isEmpty: false, updatedAt: "2026-11-01T00:00:00.000Z" },
    { key: "EMPTY_ONE", isEmpty: true },
    { key: "NULL_ONE", isEmpty: true },
  ]);
  assert.ok(!env.text.includes(SECRET_VALUE), "env değeri yanıtta yok");
  assert.ok(!/"(value|uuid|is_literal|isLiteral)"/.test(env.text), "değer benzeri alan yok");

  // ------------------------------------------------------------------ kullanım
  const usage = await get(`/projects/${OWN}/usage`);
  assert.equal(usage.status, 200);
  assert.equal(calls.findLast((c) => c[0] === "usage")[1], "24h", "varsayılan aralık 24h");
  assert.equal(usage.json.usage.resource.status, "LIVE");
  assert.equal(usage.json.usage.cpuCount, 8);
  assert.ok(!usage.text.includes("leak") && !usage.text.includes("başka proje") && !usage.text.includes("diğer hizmet"), "yalnız bu dağıtım");
  assert.equal((await get(`/projects/${OWN}/usage?range=99y`)).status, 400);
  assert.equal((await get(`/projects/${OWN}/usage?range=../x`)).status, 400);

  // ------------------------------------------------- stack (proje ayrıntısı)
  const detail = async (headers = auth) => (await get(`/projects/${OWN}`, headers));
  const STACK_KEYS = ["frameworkVersion", "framework", "keyDependencies", "language", "nodeVersion", "packageManager", "projectType", "source"].sort();
  let r = await detail();
  assert.equal(r.status, 200);
  assert.equal(r.json.project.stack, null, "tarama de derleme günlüğü de yoksa null");
  assert.ok(!("stack" in list.json.projects[0]), "liste stack taşımaz");

  stackLog = "npm ci\nNode.js v20.11.0\n+ express@4.19.2\n+ @acme/private@1.0.0\n+ proje-aaaa@1.0.0\nDATABASE_PASSWORD=hunter2hunter2";
  r = await detail(limitedAuth);
  assert.equal(r.json.project.stack.source, "build_log");
  assert.deepEqual(Object.keys(r.json.project.stack).sort(), STACK_KEYS);
  assert.deepEqual([r.json.project.stack.framework, r.json.project.stack.packageManager, r.json.project.stack.language, r.json.project.stack.nodeVersion],
    ["express", "npm", "node", "20.11.0"]);
  assert.deepEqual(r.json.project.stack.keyDependencies, [{ name: "express", version: "4.19.2" }], "özel kapsam ve proje adı dışarıda");
  assert.ok(!r.text.includes("hunter2") && !r.text.includes("@acme"), "günlük metni sızmaz (allowLogs=false jeton)");
  stackLog = null;

  const many = Array.from({ length: 40 }, (_, i) => ({ name: `paket-${i}`, version: "1.0.0", extra: "leak" }));
  scanRow = {
    profile: {
      project_type: "backend-api", language: "node", framework: "express", framework_version: "4.19.2", package_manager: "npm",
      node_version: "20.11.0", secret: "leak-profile", repo_url: "leak-repo",
      key_dependencies: [{ name: "@acme/x", version: "1.0.0" }, { name: "UPPER", version: "x".repeat(41) }, { name: "ok", version: "1 2" }, ...many],
    },
  };
  const beforeScanStack = calls.length;
  r = await detail();
  const stack = r.json.project.stack;
  assert.equal(stack.source, "image_scan");
  assert.deepEqual(Object.keys(stack).sort(), STACK_KEYS);
  assert.equal(stack.keyDependencies.length, 20, "en çok 20 bağımlılık");
  assert.ok(stack.keyDependencies.every((d) => Object.keys(d).join() === "name,version" && /^paket-/.test(d.name)), "güvensiz ad/sürüm elenir");
  assert.ok(!r.text.includes("leak"), "fazladan alan sızmaz");
  assert.ok(!calls.slice(beforeScanStack).some((c) => c[0] === "getBuild" || c[0] === "listBuilds"), "tarama varsa günlük okunmaz");

  scanRow = { profile: { framework: "x".repeat(200), node_version: "v20; rm", language: "bad lang!", key_dependencies: "nope" } };
  stackLog = null;
  assert.equal((await detail()).json.project.stack, null, "geçersiz alanlar elenir, boş profil -> null");
  scanRow = null;

  // ------------------------------------------------------------- güvenlik
  r = await get(`/projects/${OWN}/security`);
  assert.deepEqual([r.status, r.json], [200, { scannedAt: null }], "tarama yok");
  const findings = Array.from({ length: 14 }, (_, i) => ({
    pkg: `lib${i}`, installed: "1.0.0", fixed: "1.0.1", cve: `CVE-2026-${1000 + i}`, severity: "high", layer: "leak", path: "/app/leak",
  }));
  findings[0] = { ...findings[0], pkg: "@acme/internal" };
  findings[1] = { ...findings[1], cve: "not-a-cve" };
  findings[2] = { ...findings[2], installed: "9".repeat(61), fixed: null };
  scanRow = {
    scanned_at: "2026-11-16T03:00:00Z", critical_count: 1, high_count: 2, medium_count: -5, low_count: "x", unknown_count: 0, fixable_count: 7,
    top_findings: findings, cve_ids: ["leak"], image_tag: "leak-tag", profile: { leak: 1 },
  };
  r = await get(`/projects/${OWN}/security`, limitedAuth);
  assert.equal(r.status, 200, "allowLogs gerekmez");
  assert.deepEqual(Object.keys(r.json).sort(), ["counts", "fixableCount", "scannedAt", "topFindings"]);
  assert.equal(r.json.scannedAt, "2026-11-16T03:00:00.000Z");
  assert.deepEqual(r.json.counts, { critical: 1, high: 2, medium: 0, low: 0, unknown: 0 });
  assert.equal(r.json.fixableCount, 7);
  assert.equal(r.json.topFindings.length, 9, "10 ile sınırlı; geçersiz CVE elenir");
  assert.ok(r.json.topFindings.every((f) => Object.keys(f).join() === "package,installed,fixed,severity,cve"));
  assert.equal(r.json.topFindings[0].package, null, "kapsamlı özel ad maskelenir");
  assert.equal(r.json.topFindings[1].installed, null, "60 karakter üstü sürüm elenir");
  assert.equal(r.json.topFindings[1].fixed, null);
  assert.equal(r.json.topFindings[2].severity, "HIGH");
  assert.ok(!r.text.includes("leak") && !r.text.includes("@acme") && !r.text.includes("not-a-cve"), "fazladan alan sızmaz");
  // Nixpacks platform tabanı: müşteri yanıtında yalnız tarafsız not var, platform bulgusu/sayısı yok.
  scanRow = { ...scanRow, base_kind: "nixpacks", platform_counts: { critical: 9 }, platform_cve_ids: ["CVE-2026-9999"], platform_top_findings: [{ cve: "CVE-2026-9999" }] };
  r = await get(`/projects/${OWN}/security`);
  assert.deepEqual(r.json.platformLayer, { managed: true, note: "Platform katmanı (derleme tabanı) DeployVera tarafından düzenli güncellenir" });
  assert.ok(!r.text.includes("CVE-2026-9999") && !r.text.includes("platform_"), "platform bulguları Veyra get_security'e sızmaz");
  assert.deepEqual(r.json.counts, { critical: 1, high: 2, medium: 0, low: 0, unknown: 0 }, "sayılar yalnız müşteri bulguları");
  scanRow = null;

  // ------------------------------------------------------------- yalnız okuma
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    for (const path of ["/projects", `/projects/${OWN}`, `/projects/${OWN}/builds`, `/projects/${OWN}/security`]) {
      const response = await fetch(`${base}${path}`, { method, headers: auth, body: method === "DELETE" ? undefined : "{}" });
      assert.equal(response.status, 405, `${method} ${path}`);
      assert.equal(response.headers.get("allow"), "GET, HEAD");
    }
  }
  assert.equal((await get("/unknown")).status, 404);
  assert.equal((await get("/projects/" + OWN + "/envs")).status, 404, "değer taşıyan uç yok");
});

// ---------------------------------------------------- jeton başına hız sınırı
await serve(buildApp({ tokenLimiter: (req, res, next) => { limited = req.assistant?.tokenId === "tok"; return res.status(429).json({ code: "RATE_LIMITED" }); } }), async (base) => {
  const response = await fetch(`${base}/projects`, { headers: auth });
  assert.equal(response.status, 429);
  assert.equal(limited, true, "sınırlayıcı jeton kimliğini görür (kimlik doğrulamadan sonra çalışır)");
});

// ------------------------------------------------------------- saf yardımcılar
{
  const lines = [
    "connecting postgres://u:p@host/db now",
    "mongodb+srv://admin:s3cret@cluster0.example.net/x?retryWrites=true",
    "redis://:redispass@cache:6379/0",
    "amqps://guest:guestpw@mq.internal:5671",
    "docker run -e DATABASE_URL=postgres://u:pw@h/db -e PORT=3000 img",
    "docker run --env REDIS_HOST=cache.internal:6379 img",
    "docker build --build-arg SMTP_RELAY=smtp.example.net:587 .",
    "MONGO_URI='mongodb://a:b@c/d'",
    'SENTRY_DSN="https://key@o1.ingest.sentry.io/1"',
    'AMQP_CONN=amqp://x',
    '{"DATABASE_URL": "postgres://u:p@h/d", "PORT": "3000"}',
    "PORT=3000 NODE_ENV=production",
    "GET https://example.test/path no creds here",
  ].join("\n");
  const out = redactForAssistant(lines);
  for (const secret of ["u:p@", "s3cret", "redispass", "guestpw", "u:pw@", "cache.internal", "smtp.example.net", "a:b@", "key@o1", "amqp://x", "postgres://u"]) {
    assert.ok(!out.includes(secret), `maskelenmeli: ${secret}`);
  }
  assert.ok(out.includes("postgres://[REDACTED]@host/db"), "şema ve ana makine kalır");
  assert.ok(out.includes("mongodb+srv://[REDACTED]@cluster0.example.net/x"));
  assert.ok(out.includes("redis://[REDACTED]@cache:6379/0"));
  assert.ok(out.includes("-e DATABASE_URL=[REDACTED] -e PORT=3000"), "ilgisiz değişken korunur");
  assert.ok(out.includes("PORT=3000 NODE_ENV=production") && out.includes("https://example.test/path"));
  // Paylaşılan temizleyici DEĞİŞMEDİ: aynı girdide ek kurallar yalnız asistan yolunda.
  assert.equal(sanitizeBuildLog("-e REDIS_HOST=cache.internal"), "-e REDIS_HOST=cache.internal", "paylaşılan temizleyici aynı kaldı");
  assert.equal(redactForAssistant(undefined), "");
}
{
  assert.equal(repositoryName("https://user:pass@gitlab.com/group/sub/repo.git/"), "group/sub/repo");
  assert.equal(repositoryName("not a url"), null);
  assert.equal(repositoryName(null), null);

  const secretLine = "API_TOKEN=abcdef123456 ok";
  const result = boundedLog(`${"a".repeat(10)}\n${secretLine}`);
  assert.ok(result.text.includes("API_TOKEN=[REDACTED]"));
  const long = boundedLog("é".repeat(100_000));
  assert.ok(Buffer.byteLength(long.text) <= MAX_LOG_BYTES && long.truncated && !long.text.includes("�"));
  assert.deepEqual(boundedLog(undefined), { text: "", lineCount: 0, truncated: false });

  assert.deepEqual(toEnvKeys("nope"), []);
  assert.deepEqual(toEnvKeys([{ key: "A", value: "x", extra: "y" }]), [{ key: "A", isEmpty: false }]);
  assert.equal(toProject(row(OWN, { plan_name: "Düz ad" })).plan.name, "Düz ad");
  assert.deepEqual(toProject(row(OWN, { custom_domain: "ozel.example.test" })).domains, ["ozel.example.test", "app-x.apps.example.test"]);
}

// ------------------------------------------------ platform (yönetici) jetonu
{
  const ADMIN_ID = "99999999-9999-4999-8999-999999999999";
  const OTHER_OWNER = "88888888-8888-4888-8888-888888888888";
  const platformToken = generateToken();
  const platformRecords = new Map([[platformToken.hash, {
    token_id: "tok-platform", user_id: ADMIN_ID, expires_at: new Date(NOW + 3_600_000), revoked_at: null, last_used_at: null,
    user_status: "ACTIVE", user_role: "admin", allow_logs: true, deployment_ids: [], scope: "platform",
  }]]);
  const platformCalls = [];
  const platform = {
    async listProjects(adminId) {
      platformCalls.push(["listProjects", adminId]);
      return [row(OWN, { user_id: OTHER_OWNER }), row(UNLISTED, { user_id: USER_ID })];
    },
    async getProject(adminId, id) {
      platformCalls.push(["getProject", adminId, id]);
      return id === FOREIGN ? null : row(id, { user_id: OTHER_OWNER });
    },
  };
  const calls0 = calls.length;
  const app = express();
  app.use("/api/assistant/v1", makeAssistantApi({
    data, platform,
    requireAssistantToken: makeRequireAssistantToken({ store: { async authenticate(h) { return platformRecords.get(h) ?? null; }, async touch() {} }, now: () => NOW, logger: silent }),
    preAuthLimiter: pass, tokenLimiter: pass, logger: silent,
  }));
  await serve(app, async (base) => {
    const headers = { authorization: `Bearer ${platformToken.token}` };
    const get = async (path, init = {}) => {
      const response = await fetch(`${base}${path}`, { headers, ...init });
      const text = await response.text();
      return { status: response.status, text, json: text ? JSON.parse(text) : null };
    };
    const all = await get("/projects");
    assert.equal(all.status, 200);
    assert.equal(all.json.projects.length, 2, "açık liste yok: tüm projeler");
    assert.deepEqual(platformCalls[0], ["listProjects", ADMIN_ID]);
    assert.ok(!all.text.includes("ghp_SECRET") && !all.text.includes("leak-") && !all.text.includes(OTHER_OWNER), "sahip kimliği ve repo sırrı yanıta girmez");

    // Okumalar projenin SAHİBİ bağlamında yapılır; yönetici kimliği veri katmanına gitmez.
    const builds = await get(`/projects/${UNLISTED}/builds?take=3`);
    assert.equal(builds.status, 200);
    assert.equal(builds.json.builds.length, 3);
    const usage = await get(`/projects/${UNLISTED}/usage`);
    assert.equal(usage.status, 200);
    assert.ok((await get(`/projects/${UNLISTED}/env-keys`)).json.envKeys.every((entry) => !("value" in entry)));
    assert.equal((await get(`/projects/${FOREIGN}`)).status, 404, "bilinmeyen proje 404");
    assert.equal((await get(`/projects/${UNLISTED}/commit-status`)).status, 404, "yönetici jetonu müşteri adına kaynak sağlayıcıya gitmez");

    // Günlükler platform jetonunda DB'de allow_logs=true görünse bile kapalı kalır.
    assert.equal((await get(`/projects/${UNLISTED}/logs`)).status, 403);
    assert.equal((await get(`/projects/${UNLISTED}/builds/build-0/log`)).status, 403);

    // Yazma yok.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      assert.equal((await get(`/projects/${UNLISTED}`, { method })).status, 405, method);
    }
    assert.ok(calls.slice(calls0).every(([name]) => ["latestScan", "listBuilds", "getBuild", "usage", "listEnv", "getProject", "listProjects"].includes(name)));
  });
}

console.log("assistant-api smoke: scope 404s, bounded sanitized logs, key-only env response and explicit field lists verified");

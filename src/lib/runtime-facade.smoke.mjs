import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Coolify ve motor aynı sahte fetch'ten geçer; hangisinin çağrıldığı URL'den okunur.
process.env.COOLIFY_URL = "http://coolify.test";
process.env.COOLIFY_TOKEN = "coolify-token";
process.env.COOLIFY_SERVER_UUID = "server-1";
process.env.ENGINE_RUNTIME_URL = "http://engine.test:18080";
process.env.ENGINE_RUNTIME_TOKEN = "engine-token-0123456789";
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  calls.push({ side: target.startsWith("http://coolify.test") ? "coolify" : "engine", method: init.method ?? "GET", path: new URL(target).pathname + new URL(target).search, body: init.body });
  const payload = target.endsWith("/v1/workloads/dv-aaaaaaaaaaaa") ? { replicas: 1, current_release: 3, hosts: [] }
    : target.includes("/releases") && !/releases\/\d/.test(target) ? [{ id: 5, status: "finished", source_ref: "abc1234", created_at: "2026-12-21T10:00:00Z", finished_at: "2026-12-21T10:01:00Z" }]
      : { id: 6, status: "queued" };
  return { ok: true, status: 200, headers: new Map(), text: async () => (target.includes("/logs") ? "container log" : JSON.stringify(payload)) };
};

const runtime = await import("./runtime.js");
// Derleme kapıları Redis/veritabanı ister; motor-panel-kapsam.smoke.mjs onları ayrıca sınar.
runtime.__setDeployGates({ risk: async () => null, preflight: async () => null, record: async () => {} });
const take = () => calls.splice(0, calls.length);
const coolifyRow = { id: "d1", runtime: "COOLIFY", coolify_app_uuid: "app-1", coolify_resource_kind: "APPLICATION", engine_workload_id: null };
const engineRow = { ...coolifyRow, id: "d2", runtime: "ENGINE", engine_workload_id: "dv-aaaaaaaaaaaa", source_provider: "PUBLIC", repo_url: "https://github.com/a/b" };

// Bayrak kapalı (varsayılan): ENGINE işaretli satır bile COOLIFY'a gider (kill switch); motora hiç istek çıkmaz.
delete process.env.ENGINE_RUNTIME_ENABLED;
assert.equal(runtime.runtimeOf(engineRow), "COOLIFY");
await runtime.stop(engineRow);
assert.deepEqual(take().map((c) => `${c.side} ${c.method} ${c.path}`), ["coolify POST /api/v1/applications/app-1/stop"]);

// COOLIFY satırı bayrak açıkken de Coolify'a aynen delege eder.
process.env.ENGINE_RUNTIME_ENABLED = "true";
assert.equal(runtime.runtimeOf(coolifyRow), "COOLIFY");
await runtime.stop(coolifyRow);
await runtime.listBuilds(coolifyRow, { skip: 0, take: 3 });
await runtime.cancelBuild(coolifyRow, "build-uuid-1");
assert.deepEqual(take().map((c) => `${c.side} ${c.method} ${c.path}`), [
  "coolify POST /api/v1/applications/app-1/stop",
  "coolify GET /api/v1/deployments/applications/app-1?skip=0&take=3",
  "coolify POST /api/v1/deployments/build-uuid-1/cancel",
]);

// ENGINE satırı: her çağrı motora, Coolify'a HİÇ.
assert.equal(runtime.runtimeOf(engineRow), "ENGINE");
await runtime.stop(engineRow);
await runtime.restart(engineRow);
assert.equal((await runtime.deploy(engineRow, { ref: "deadbeef" })).deployments[0].deployment_uuid, "engine-6");
await runtime.start(engineRow); // yayında sürüm var: yalnız replicas 1
await runtime.rollback(engineRow, 3);
await runtime.cancelBuild(engineRow, "engine-6");
assert.equal((await runtime.runtimeLogs(engineRow, 50)).logs, "container log");
assert.equal((await runtime.listBuilds(engineRow, { skip: 0, take: 5 }))[0].deployment_uuid, "engine-5");
assert.equal((await runtime.buildLog(engineRow, "engine-5")).deployment_uuid, "engine-6", "motor yanıtı Coolify biçimine çevrilir");
await runtime.setEnv(engineRow, { A: { value: "1", scope: "runtime" } });
await runtime.applyResourceLimits(engineRow, { memoryMb: 256, cpus: 0.25, buildLimits: { memory: "2g", cpus: "1" } });
const engineCalls = take();
assert.ok(engineCalls.every((c) => c.side === "engine"), JSON.stringify(engineCalls));
assert.deepEqual(engineCalls.map((c) => `${c.method} ${c.path}`).slice(0, 8), [
  "POST /v1/workloads/dv-aaaaaaaaaaaa/stop",
  "POST /v1/workloads/dv-aaaaaaaaaaaa/restart",
  "GET /v1/workloads/dv-aaaaaaaaaaaa",
  "POST /v1/workloads/dv-aaaaaaaaaaaa/deploy",
  "GET /v1/workloads/dv-aaaaaaaaaaaa",
  "POST /v1/workloads/dv-aaaaaaaaaaaa/start",
  "POST /v1/workloads/dv-aaaaaaaaaaaa/rollback",
  "POST /v1/workloads/dv-aaaaaaaaaaaa/releases/6/cancel",
]);
assert.deepEqual(JSON.parse(engineCalls[3].body), { ref: "deadbeef" }, "herkese açık depoda git_token yok");
assert.deepEqual(JSON.parse(engineCalls[6].body), { release: 3 });
const patch = engineCalls.find((c) => c.method === "PATCH");
assert.deepEqual(JSON.parse(patch.body).spec.limits, { memory_mb: 256, cpus: 0.25 });
assert.deepEqual(JSON.parse(patch.body).spec.build, { memory_mb: 2048, cpus: 1 });

// Hosts boşken alan adı uygulaması motora yazmaz (trafik geçişi ayrı adım); COOLIFY'da alan adı aynen gider.
await runtime.applyDomains(engineRow, ["https://x.example.com"]);
assert.deepEqual(take().map((c) => `${c.side} ${c.method}`), ["engine GET"], "yalnız okuma; PATCH yok");
await runtime.applyDomains(coolifyRow, ["https://x.example.com"]);
assert.deepEqual(take().map((c) => `${c.side} ${c.method} ${c.path}`), ["coolify PATCH /api/v1/applications/app-1"]);

// İstemci IP kipi: ENGINE'de spec'in gerisi korunarak yazılır; COOLIFY'da çağrı yok (host uzlaştırıcısı DB'den okur).
await runtime.applyClientIpMode(engineRow, "TRANSPARENT");
{
  const written = take();
  assert.deepEqual(written.map((c) => `${c.side} ${c.method}`), ["engine GET", "engine PATCH"]);
  assert.equal(JSON.parse(written[1].body).spec.client_ip_mode, "header", "ayar kapalıyken motora şeffaf kip yazılmaz");
}
await runtime.applyClientIpMode(coolifyRow, "TRANSPARENT");
assert.deepEqual(take(), []);

// Özel depo: kısa ömürlü belirteç deploy gövdesine konur, hiçbir yere kalıcı yazılmaz.
{
  const { engineGitSource } = await import("./git-read-token.js");
  const deps = { github: { readToken: async () => "gho_short" }, gitlab: { readToken: async () => "glpat_short" },
    giteaOAuth: { repositoryCloneUrl: async () => "https://deployvera:clone-pass@git.example.com/api/gitea/git/u/7" } };
  assert.deepEqual(await engineGitSource({ source_provider: "GITHUB", user_id: "u", repo_url: "https://github.com/a/b" }, deps), { url: "https://github.com/a/b", token: "gho_short" });
  assert.equal((await engineGitSource({ source_provider: "GITLAB", user_id: "u", repo_url: "https://gitlab.com/a/b" }, deps)).token, "glpat_short");
  assert.deepEqual(await engineGitSource({ source_provider: "GITEA", user_id: "u", source_project_id: 7, repo_url: "https://git.example.com/a/b" }, deps), { url: "https://git.example.com/api/gitea/git/u/7", token: "clone-pass" });
  assert.equal((await engineGitSource({ source_provider: "PUBLIC", repo_url: "https://github.com/a/b" }, deps)).token, null);
  await assert.rejects(engineGitSource({ source_provider: "ZIP", repo_url: "x" }, deps), { code: "UNSUPPORTED_SOURCE" });
  // Belirteç deploy gövdesinde gider; log satırına/hataya girmez.
  const sourceMod = await import("./git-read-token.js");
  assert.ok(sourceMod.engineGitSource);
  const logged = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(original)) console[k] = (...a) => logged.push(a.join(" "));
  const { createEngineClient } = await import("./engine-runtime.js");
  const sent = [];
  runtime.__setEngineClient(createEngineClient({ fetchImpl: async (u, init) => { if (init.body) sent.push(JSON.parse(init.body)); return { ok: true, status: 202, text: async () => JSON.stringify({ id: 9 }) }; } }));
  runtime.__setGitSource(async () => ({ url: "https://github.com/a/b", token: "gho_short" }));
  await runtime.deploy({ ...engineRow, source_provider: "GITHUB" }, { ref: "c0ffee1" });
  assert.deepEqual(sent[0], { ref: "c0ffee1", git_token: "gho_short" });
  runtime.__setEngineClient(createEngineClient({ fetchImpl: async () => ({ ok: false, status: 502, text: async () => "gho_short leaked?" }) }));
  runtime.__setGitSource(async () => ({ url: "https://github.com/a/b", token: "gho_short" }));
  const failed = await runtime.deploy({ ...engineRow, source_provider: "GITHUB" }, { ref: "x" }).catch((e) => e);
  Object.assign(console, original);
  assert.equal(failed.code, "ENGINE_HTTP_502");
  assert.ok(![failed.message, ...logged].join("\n").match(/gho_short|engine-token/));
}

// syncEngineStatus (deployments.js): Coolify'a dokunmadan motor durumunu setStatus'a yazar.
{
  const source = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
  const sync = source.match(/(async function syncEngineStatus[\s\S]*?)\n\}\n/)[1] + "\n}";
  for (const [workload, releases, expected] of [
    [{ replicas: 1, generation: 1, observed_generation: 1, current_release: 5 }, [{ id: 5, status: "live", created_at: "2026-12-21T10:00:00Z", finished_at: "2026-12-21T10:01:00Z" }], "LIVE"],
    [{ replicas: 1, generation: 1, observed_generation: 1, current_release: null }, [{ id: 6, status: "building" }], "BUILDING"],
    [{ replicas: 0, generation: 1, observed_generation: 1, current_release: 5 }, [{ id: 5, status: "live" }], "STOPPED"],
  ]) {
    const written = []; const slots = [];
    const fn = runInNewContext(`(${sync})`, {
      runtime: { status: async () => ({ workload, releases }) }, mapEngineStatus: (await import("./engine-runtime.js")).mapEngineStatus,
      findDeployment: async () => ({}), mustNotRun: () => false, captureTerminalBuilds: async () => 0, rawBuildsFrom: () => [], releaseBuildSlot: async (...a) => slots.push(a),
      setStatus: async (user, id, status, extra) => { written.push({ status, extra }); return { status }; },
      coolify: new Proxy({}, { get() { throw new Error("ENGINE satırı Coolify'a dokunmamalı"); } }),
    });
    assert.equal((await fn("user", { id: "d2" })).status, expected);
    assert.equal(written[0].extra.preserveAttempt, true);
    assert.equal(slots.length, expected === "BUILDING" ? 0 : 1, "geçiş durumu dışında derleme yuvası bırakılır");
  }
  // Çağrı noktaları: syncStatus başında ENGINE kısa devresi var, Coolify çağrılarından önce.
  const sync2 = source.slice(source.indexOf("export async function syncStatus"));
  assert.ok(sync2.indexOf('isEngine(deployment)) return syncEngineStatus') > 0);
  assert.ok(sync2.indexOf("syncEngineStatus") < sync2.indexOf("coolify.getResource"));
  // ENGINE satırında Coolify'a bağlı yan etkiler setStatus'ta kapalı.
  assert.match(source, /const coolifyBound = before\?\.runtime !== "ENGINE"/);
  assert.match(source, /liveAppUuid = coolifyBound/);
}
console.log("PASS: facade routes by runtime (flag off => Coolify), Coolify path delegates unchanged, engine never touches Coolify, tokens never logged");

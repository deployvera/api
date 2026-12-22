import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import {
  createEngineClient, engineRuntimeConfig, workloadBody, patchBodyFrom, strategyFor, mapEngineStatus, releaseToRawBuild,
  buildIdOf, releaseIdOf, workloadIdFor, EngineRuntimeError, TIMEOUT_MS,
} from "./engine-runtime.js";

const deployment = {
  id: "11111111-2222-3333-4444-555555555555", repo_url: "https://github.com/acme/site", branch: "main", build_pack: "nixpacks",
  port: 3000, assigned_memory_mb: 512, assigned_cpu: 0.5, domain: "https://site-ab12.apps.deployvera.com", plan_id: "container-basic",
};
const domainUrls = ["https://site-ab12.apps.deployvera.com", "https://example.com", "https://www.example.com"];

// Şema eşleme: nixpacks -> railpack, kök dizin/Dockerfile alanları yalnız varsayılan dışında, trafik YOK (hosts boş, replicas 0).
{
  const body = workloadBody(deployment, { domainUrls, healthPath: "/healthz", buildLimits: { memory: "2g", cpus: "1" }, gitUrl: deployment.repo_url });
  assert.equal(body.id, "dv-111111112222");
  assert.equal(body.replicas, 0);
  assert.deepEqual(body.hosts, []);
  assert.deepEqual(body.source, { kind: "git", url: "https://github.com/acme/site", ref: "main" });
  assert.equal(body.port, 3000);
  assert.equal(body.spec.strategy, "railpack");
  assert.deepEqual(body.spec.health, { path: "/healthz" });
  assert.deepEqual(body.spec.limits, { memory_mb: 512, cpus: 0.5 });
  assert.deepEqual(body.spec.build, { memory_mb: 2048, cpus: 1 });
  assert.equal(body.spec.edge.noindex, false);
  assert.equal(body.spec.client_ip_mode, "header");
  const transparent = () => workloadBody({ ...deployment, client_ip_mode: "TRANSPARENT" }).spec.client_ip_mode;
  delete process.env.ENGINE_TRANSPARENT_IP_ENABLED;
  assert.equal(transparent(), "header", "sunucu adımı doğrulanmadan şeffaf kip 503 demektir");
  process.env.ENGINE_TRANSPARENT_IP_ENABLED = "true";
  assert.equal(transparent(), "transparent");
  delete process.env.ENGINE_TRANSPARENT_IP_ENABLED;
  assert.deepEqual(body.spec.edge.noindex_hosts, [], "motor hosts'ta olmayan noindex adını 400 ile reddeder");
  const live = workloadBody(deployment, { domainUrls, withHosts: true }).spec.edge;
  assert.deepEqual([live.noindex, live.noindex_hosts], [false, ["site-ab12.apps.deployvera.com"]], "yalnız varsayılan apps alan adı noindex; müşteri alan adı asla");
  assert.equal(workloadBody(deployment, { domainUrls: ["https://site-ab12.apps.deployvera.com"] }).spec.edge.noindex, true, "yalnız apps adı olan taslak bütünüyle noindex");
  assert.equal(body.spec.edge.basic_auth, undefined);
  // PATCH id ve replicas taşımaz (replicas yaşam döngüsü uçlarının işidir).
  assert.deepEqual(Object.keys(patchBodyFrom(body)).sort(), ["hosts", "port", "source", "spec"]);
}
{
  const docker = workloadBody({ ...deployment, build_pack: "dockerfile" }, { baseDirectory: "/services/api", dockerfileLocation: "/docker/Api.Dockerfile", withHosts: true, domainUrls });
  assert.equal(docker.spec.strategy, "dockerfile");
  assert.equal(docker.source.base_directory, "services/api");
  assert.equal(docker.source.dockerfile, "docker/Api.Dockerfile");
  assert.equal(docker.replicas, 1);
  assert.deepEqual(docker.hosts, ["site-ab12.apps.deployvera.com", "example.com", "www.example.com"]);
  const root = workloadBody({ ...deployment, build_pack: "dockerfile" }, { baseDirectory: "/", dockerfileLocation: "/Dockerfile" });
  assert.equal(root.source.base_directory, undefined);
  assert.equal(root.source.dockerfile, undefined);
  // Railpack Dockerfile yolu taşımaz.
  assert.equal(workloadBody(deployment, { dockerfileLocation: "/x/Dockerfile" }).source.dockerfile, undefined);
}
for (const pack of ["dockercompose", "dockerimage", ""]) {
  assert.throws(() => workloadBody({ ...deployment, build_pack: pack }), { code: "UNSUPPORTED_BUILD_PACK" }, pack);
  assert.equal(strategyFor(pack), null);
}
{
  // Önizleme parolası: yalnız bcrypt özeti kabul edilir; düz metin asla gövdeye girmez.
  const hash = await bcrypt.hash("preview-password-1", 4);
  const withAuth = workloadBody(deployment, { previewAuth: { username: "preview", passwordHash: hash } });
  assert.deepEqual(withAuth.spec.edge.basic_auth, { username: "preview", password_hash: hash });
  const plain = workloadBody(deployment, { previewAuth: { username: "preview", passwordHash: "preview-password-1" } });
  assert.equal(plain.spec.edge.basic_auth, undefined);
  assert.ok(!JSON.stringify(plain).includes("preview-password-1"));
  // Ücretsiz planda/limitsiz satırda sınır alanları hiç gönderilmez.
  const bare = workloadBody({ ...deployment, assigned_memory_mb: null, assigned_cpu: null });
  assert.deepEqual(bare.spec.limits, {});
  assert.equal(bare.spec.build, undefined);
}
assert.equal(releaseIdOf(buildIdOf(42)), 42);
assert.equal(releaseIdOf("engine-0"), null);
assert.equal(releaseIdOf("abc123"), null);
assert.ok(workloadIdFor("11111111-2222-3333-4444-555555555555").length <= 40);

// Statik site: Railpack + yayın klasörü; `static` paketinde kök. Taşınacak ek yoksa alanlar hiç gönderilmez.
{
  const site = workloadBody(deployment, { publishDirectory: "/dist", isSpa: true, dockerfileLocation: "/Dockerfile" });
  assert.deepEqual([site.spec.strategy, site.spec.publish_directory, site.spec.spa, site.source.dockerfile], ["railpack", "/dist", true, undefined]);
  assert.equal(workloadBody({ ...deployment, build_pack: "static" }).spec.publish_directory, "/");
  const plain = workloadBody(deployment, { isSpa: true, volumes: [], postDeploy: "" }).spec;
  for (const key of ["publish_directory", "spa", "volumes", "post_deploy"]) assert.equal(key in plain, false, key);
  const full = workloadBody(deployment, { volumes: [{ name: "data", path: "/app/data" }], postDeploy: "npm run migrate", healthTimeoutSeconds: 120 }).spec;
  assert.deepEqual([full.volumes, full.post_deploy, full.health], [[{ name: "data", path: "/app/data" }], { command: "npm run migrate" }, { path: "/", timeout_seconds: 120 }]);
}

// Durum eşleme (Coolify'a dokunmaz): motor sürümü + iş yükü -> panel durumu.
const live = { id: 7, status: "live", created_at: "2026-12-21T10:00:00Z", finished_at: "2026-12-21T10:01:00Z" };
const w = (over = {}) => ({ replicas: 1, generation: 3, observed_generation: 3, current_release: 7, ...over });
assert.equal(mapEngineStatus({ workload: w(), releases: [{ id: 8, status: "queued" }, live] }).status, "QUEUED");
assert.equal(mapEngineStatus({ workload: w(), releases: [{ id: 8, status: "building" }] }).status, "BUILDING");
assert.equal(mapEngineStatus({ workload: w(), releases: [{ id: 8, status: "built" }] }).status, "BUILDING");
assert.equal(mapEngineStatus({ workload: w(), releases: [{ id: 8, status: "deploying" }] }).status, "STARTING");
{
  const mapped = mapEngineStatus({ workload: w(), releases: [live] });
  assert.equal(mapped.status, "LIVE");
  assert.equal(mapped.published, true);
  assert.equal(mapped.buildDurationMs, 60_000);
}
assert.equal(mapEngineStatus({ workload: w({ observed_generation: 2 }), releases: [live] }).status, "STARTING");
assert.deepEqual(mapEngineStatus({ workload: w({ instances: [{ state: "running", health: "unhealthy" }] }), releases: [live] }), { status: "FAILED", lastError: "runtime_unhealthy" });
assert.equal(mapEngineStatus({ workload: w({ instances: [{ state: "starting" }] }), releases: [live] }).status, "STARTING");
assert.equal(mapEngineStatus({ workload: w({ replicas: 0 }), releases: [live] }).status, "STOPPED");
assert.deepEqual(mapEngineStatus({ workload: w({ current_release: null }), releases: [{ id: 1, status: "failed" }] }), { status: "FAILED", lastError: "build_failed" });
// Yeni derleme başarısız ama eski sürüm yayında: müşteri sitesi çalışıyor, LIVE kalır (motor sağlık kapılı takas yapar).
assert.equal(mapEngineStatus({ workload: w(), releases: [{ id: 8, status: "failed" }, live] }).status, "LIVE");
// Yeni kurulmuş (replicas 0, sürüm yok): DURDURULDU; karar verecek veri yoksa (iş yükü okunamadı) null.
assert.deepEqual(mapEngineStatus({ workload: w({ replicas: 0, current_release: null }), releases: [] }), { status: "STOPPED" });
assert.equal(mapEngineStatus({ workload: null, releases: [] }), null);

// Sürüm -> panelin okuduğu ham derleme biçimi.
{
  const raw = releaseToRawBuild({ id: 9, status: "live", source_ref: "a".repeat(40), created_at: "2026-12-21T10:00:00Z", finished_at: "2026-12-21T10:02:00Z", log: "step 1\nstep 2" }, { withLog: true });
  assert.equal(raw.deployment_uuid, "engine-9");
  assert.equal(raw.status, "finished");
  assert.deepEqual(JSON.parse(raw.logs).map((e) => e.output), ["step 1", "step 2"]);
  assert.equal(JSON.parse(releaseToRawBuild({ id: 9, status: "queued" }).logs).length, 0, "liste günlük taşımaz");
  assert.equal(releaseToRawBuild({ id: 9, status: "cancelled" }).status, "cancelled-by-user");
}

// İstemci: Bearer, yönlendirme yok, çağrı türüne göre zaman aşımı; hata iletisi belirteç/adres/gövde içermez.
{
  const SECRET = "enk_super-secret-token-value";
  const env = { ENGINE_RUNTIME_ENABLED: "true", ENGINE_RUNTIME_URL: "http://10.20.0.1:18080/", ENGINE_RUNTIME_TOKEN: SECRET };
  assert.equal(engineRuntimeConfig(env).enabled, true);
  assert.equal(engineRuntimeConfig({ ...env, ENGINE_RUNTIME_ENABLED: "false" }).enabled, false);
  assert.equal(engineRuntimeConfig({ ...env, ENGINE_RUNTIME_TOKEN: "" }).enabled, false);
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, text: async () => (init.method === "GET" && url.includes("/logs") ? "log" : "{\"ok\":1}") }; };
  const client = createEngineClient({ env, fetchImpl });
  await client.getWorkload("dv-abc");
  await client.deploy("dv-abc", { ref: "main", git_token: "tok" });
  await client.logs("dv-abc", 5000);
  assert.equal(seen[0].url, "http://10.20.0.1:18080/v1/workloads/dv-abc");
  assert.equal(seen[0].init.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[1].init.method, "POST");
  assert.equal(seen[1].url.endsWith("/deploy"), true);
  assert.match(seen[2].url, /\/logs\?tail=2000$/, "tail sınırlanır");
  for (const kind of Object.values(TIMEOUT_MS)) assert.ok(kind >= 3000 && kind <= 10000);
  await assert.rejects(createEngineClient({ env: {}, fetchImpl }).getWorkload("a"), { code: "ENGINE_RUNTIME_DISABLED" });

  for (const failing of [
    async () => ({ ok: false, status: 500, text: async () => `leak ${SECRET}` }),
    async () => { throw Object.assign(new Error(`connect ECONNREFUSED 10.20.0.1:18080 ${SECRET}`), { name: "TypeError" }); },
    async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); },
  ]) {
    const error = await createEngineClient({ env, fetchImpl: failing }).getWorkload("a").catch((e) => e);
    assert.ok(error instanceof EngineRuntimeError);
    const blob = JSON.stringify({ m: error.message, c: error.code, s: error.stack?.split("\n")[0] });
    assert.ok(!blob.includes(SECRET) && !blob.includes("10.20.0.1"), blob);
  }
  assert.equal((await createEngineClient({ env, fetchImpl: async () => ({ ok: false, status: 409 }) }).getWorkload("a").catch((e) => e)).status, 409);
}
console.log("PASS: engine runtime spec mapping per build pack/layout/plan, status mapping, build records and client hygiene");

{
  // Motor sözleşmesi: crates/contract/src/model.rs (Source/Spec/Health/BuildLimits/Edge/BasicAuth, deny_unknown_fields).
  // edge.noindex_hosts motorda paralel PR ile ekleniyor; model.rs'e inince buradaki kümeyle birlikte doğrulanır.
  const ALLOWED = {
    body: ["id", "image", "replicas", "node_id", "port", "hosts", "spec", "source"],
    source: ["kind", "url", "ref", "base_directory", "dockerfile"],
    spec: ["client_ip_mode", "health", "limits", "drain_seconds", "strategy", "read_only", "user", "build", "edge", "publish_directory", "spa", "volumes", "post_deploy"],
    health: ["path", "timeout_seconds", "interval_ms", "retries", "start_period_secs"],
    limits: ["memory_mb", "cpus"], build: ["memory_mb", "cpus"],
    edge: ["noindex", "noindex_hosts", "basic_auth"], basic_auth: ["username", "password_hash"],
  };
  const unknown = (obj, allowed) => Object.keys(obj).filter((k) => !allowed.includes(k));
  const hash = await bcrypt.hash("preview-password-1", 4);
  for (const pack of ["dockerfile", "nixpacks", "static"]) {
    const b = workloadBody({ ...deployment, build_pack: pack }, { volumes: [{ name: "data", path: "/data" }], postDeploy: "true", healthTimeoutSeconds: 90, isSpa: true, baseDirectory: "/a", dockerfileLocation: "/d/X.Dockerfile", domainUrls, withHosts: true, buildLimits: { memory: "2g", cpus: "1" }, previewAuth: { username: "u", passwordHash: hash } });
    assert.deepEqual(unknown(b, ALLOWED.body), []);
    assert.deepEqual(unknown(b.source, ALLOWED.source), []);
    assert.deepEqual(unknown(b.spec, ALLOWED.spec), []);
    assert.deepEqual(unknown(b.spec.health, ALLOWED.health), []);
    assert.deepEqual(unknown(b.spec.limits, ALLOWED.limits), []);
    assert.deepEqual(unknown(b.spec.build, ALLOWED.build), []);
    assert.deepEqual(unknown(b.spec.edge, ALLOWED.edge), []);
    assert.deepEqual(unknown(b.spec.edge.basic_auth, ALLOWED.basic_auth), []);
  }
}

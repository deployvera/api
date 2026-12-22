import assert from "node:assert/strict";

// Motordaki derleme logunun arşive girmesi ve geri okunması; silme/askı yolunda iş yükünün kapatılması.
process.env.ENGINE_RUNTIME_URL = "http://engine.test";
process.env.ENGINE_RUNTIME_TOKEN = "tok";
delete process.env.ENGINE_RUNTIME_ENABLED; // silme/askı yolu kapatma anahtarına bakmaz
const calls = [];
let workload = { replicas: 1 };
let status = 0;
globalThis.fetch = async (url, init) => {
  const { pathname, search } = new URL(url);
  calls.push(`${init.method} ${pathname}${search}`);
  if (status) return { ok: false, status, text: async () => "" };
  return { ok: true, status: 200, text: async () => JSON.stringify(init.method === "GET" ? workload : {}) };
};

const runtime = await import("./runtime.js");
const capture = await import("./log-archive-capture.js");
const row = { id: "11111111-2222-4333-8444-555555555555", engine_workload_id: "dv-111111112222", runtime: "COOLIFY" };

await runtime.removeWorkload(row);
assert.deepEqual(calls.splice(0), ["DELETE /v1/workloads/dv-111111112222?purge=true"]);
status = 404;
await runtime.removeWorkload(row); // ikinci silme zararsız
assert.equal(await runtime.stopWorkload(row), false);
status = 503;
await assert.rejects(runtime.removeWorkload(row), { code: "ENGINE_HTTP_503" });
status = 0; calls.length = 0;
await runtime.removeWorkload({ id: row.id });
assert.equal(calls.length, 0, "iş yükü olmayan satır motora gitmez");

assert.equal(await runtime.stopWorkloadByCoolifyUuid("app", { lookup: async () => row }), true);
assert.deepEqual(calls.splice(0), ["GET /v1/workloads/dv-111111112222", "POST /v1/workloads/dv-111111112222/stop"]);
workload = { replicas: 0 };
assert.equal(await runtime.stopWorkload(row), false);
assert.equal(await runtime.stopWorkloadByCoolifyUuid("app", { lookup: async () => undefined }), false);

// Yakalama: ENGINE satırı atlanmaz; log maskelenerek (archiveLog) saklanır ve arşivden aynı biçimde okunur.
const stored = [];
const config = { enabled: true, retentionDays: 365 };
const deps = {
  list: async () => stored,
  get: async (id) => stored.find((entry) => entry.id === id),
  archive: async (entry) => { stored.push({ ...entry, id: String(stored.length), content: entry.text }); return { inserted: true }; },
  fetchBuild: async (ref) => ({
    deployment_uuid: ref, status: "failed", commit: "abcdef1234567", created_at: "2026-12-01T10:00:00.000Z",
    started_at: "2026-12-01T10:00:00.000Z", finished_at: "2026-12-01T10:01:00.000Z",
    logs: JSON.stringify([{ output: "step 1" }, { output: "boom" }]),
  }),
};
const engineRow = { ...row, runtime: "ENGINE" };
const builds = [{ deployment_uuid: "engine-7", status: "failed" }, { deployment_uuid: "engine-8", status: "in_progress" }];
assert.equal(await capture.captureTerminalBuilds(engineRow, builds, { config, deps }), 1);
assert.equal(stored[0].source, "engine-runtime");
assert.equal(stored[0].kind, "BUILD");
const [read] = await capture.archivedEngineBuilds(row.id, { buildId: "engine-7" }, deps);
assert.equal(read.status, "failed");
assert.equal(read.commit, "abcdef1234567");
assert.equal(read.finished_at, "2026-12-01T10:01:00.000Z");
assert.deepEqual(JSON.parse(read.logs).map((line) => line.output), ["step 1", "boom"]);
assert.deepEqual(await capture.archivedEngineBuilds(row.id, { skip: ["engine-7"] }, deps), []);
assert.deepEqual(await capture.archivedEngineBuilds(row.id, {}, { list: async () => { throw new Error("db"); } }), []);

// Silme öncesi: motor listesi okunamasa da Coolify geçmişi arşivlenir; ikisi de varsa ikisi de.
for (const engineFails of [false, true]) {
  const seen = [];
  assert.equal(await capture.captureBeforeRemoval({ ...row, coolify_app_uuid: "app" }, {
    config,
    deps: {
      listBuilds: async () => [{ deployment_uuid: "coolify-1" }],
      listEngineBuilds: async () => { if (engineFails) throw new Error("down"); return [{ deployment_uuid: "engine-7" }]; },
    },
    capture: { snapshot: async () => {}, builds: async (_d, list) => seen.push(list[0].deployment_uuid) },
  }), true);
  assert.deepEqual(seen.sort(), engineFails ? ["coolify-1"] : ["coolify-1", "engine-7"]);
}

// Askı taraması: Coolify uygulaması kapalı görünse de motordaki iş yükü durdurulur.
const { sweepSuspendedAccountResources } = await import("./suspended-resource-sweeper.js");
const marked = [];
const sweep = await sweepSuspendedAccountResources({}, {
  list: async () => [{ resource_kind: "APPLICATION", resource_id: "d1", coolify_uuid: "app", account_id: "a" }],
  stopEngine: async () => true,
  getResource: async () => ({ status: "exited" }),
  stopResource: async () => assert.fail("kapalı Coolify kaynağı durdurulmaz"),
  markStopped: async (r) => marked.push(r.resource_id),
  logger: { warn() {}, error() {} },
});
assert.equal(sweep.stopped, 1);
assert.deepEqual(marked, ["d1"]);
console.log("PASS: engine build archive round trip, workload removal/stop, suspension sweep");

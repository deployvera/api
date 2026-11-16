import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const source = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
const body = source.match(/export (async function control\(userId[\s\S]*?\n}\n)/)[1];
class DeployError extends Error { constructor(code) { super(code); this.code = code; } }
const build = (kind, denySource) => {
  const calls = [];
  const fn = runInNewContext(`(${body})`, {
    DeployError, ACTIONS: { start: 1, restart: 1, stop: 1 }, GATED_ACTIONS: new Set(["start", "restart"]), STOP_SNAPSHOT_WAIT: 0,
    findDeployment: async () => ({ id: "d", coolify_resource_kind: kind, source_provider: "GITHUB" }),
    assertServiceOperable: () => calls.push("operable"),
    assertDeploymentSourceAccess: async (user, dep, opts) => { calls.push(["source", user, opts]); if (denySource) throw new DeployError("GITHUB_REPO_FORBIDDEN"); },
    acquireBuildSlot: async () => calls.push("slot"), releaseBuildSlot: async () => calls.push("release"),
    managedLifecycleResources: async () => [], captureRuntimeSnapshot: async () => {},
    runLifecycleAction: async () => calls.push("coolify"), recordEvent: async () => {}, setStatus: async (_u, _d, s) => ({ status: s }),
  });
  return { fn, calls };
};
for (const action of ["start", "restart"]) {
  // Kaynak erişimi kaybolmuşsa Coolify'a hiç gidilmez.
  const denied = build("APPLICATION", true);
  await assert.rejects(denied.fn("owner", "d", action), { code: "GITHUB_REPO_FORBIDDEN" });
  assert.equal(denied.calls.includes("coolify"), false, `${action}: Coolify çağrılmamalı`);
  assert.equal(denied.calls.includes("slot"), false);
  // Erişim varsa, Coolify'dan ÖNCE ve deploy() ile aynı repairLegacy seçeneğiyle doğrulanır.
  const ok = build("APPLICATION", false);
  await ok.fn("owner", "d", action);
  assert.equal(JSON.stringify(ok.calls.slice(0, 3)), JSON.stringify(["operable", ["source", "owner", { repairLegacy: true }], "slot"]));
  assert.ok(ok.calls.indexOf("coolify") > 1);
  // Native Compose (SERVICE) uygulama kaynağına sahip değildir.
  const compose = build("SERVICE", true);
  await compose.fn("owner", "d", action);
  assert.equal(compose.calls.some((c) => Array.isArray(c)), false);
}
// stop her zaman serbest: kaynak denetimi yok.
const stop = build("APPLICATION", true);
await stop.fn("owner", "d", "stop");
assert.equal(stop.calls.some((c) => Array.isArray(c)), false);
console.log("PASS: start/restart, Coolify çağrısından önce özel kaynak erişimini yeniden doğrular; stop ve Compose etkilenmez");

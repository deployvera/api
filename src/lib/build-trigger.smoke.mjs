import assert from "node:assert/strict";
import { buildTrigger } from "./build-trigger.js";
assert.equal(buildTrigger({ is_api: true }, "PUSH"), "PUSH");
assert.equal(buildTrigger({ is_api: true }, "MANUAL"), "MANUAL");
assert.equal(buildTrigger({ is_webhook: true }), "PUSH");
assert.equal(buildTrigger({ is_webhook: "false", is_api: "true" }), "API");
assert.equal(buildTrigger({ is_webhook: "1", is_api: true }), "PUSH");
assert.equal(buildTrigger({ is_api: true }), "API");
assert.equal(buildTrigger({ is_api: false, is_webhook: false }), "MANUAL");
console.log("✓ Build trigger provenance tests passed");

const { readFileSync } = await import('node:fs');
const { runInNewContext } = await import('node:vm');
const sourceText = readFileSync(new URL('./coolify.js', import.meta.url), 'utf8');
class CoolifyError extends Error { constructor(status, message) { super(message); this.name = 'CoolifyError'; this.status = status; } }
for (const status of ['queued', 'in_progress', 'running']) {
  let requests = 0;
  const trigger = runInNewContext(`(${triggerSource})`, {
    listApplicationDeployments: async () => ({ deployments: [{ status }] }),
  });
}
for (const source of ['MANUAL', 'PUSH']) {
  let requests = 0;
  const trigger = runInNewContext(`(${triggerSource})`, {
    listApplicationDeployments: async () => [{ status: 'finished' }],
  });
  assert.equal(requests, 1);
}
assert.match(entry, /error.name === "CoolifyError" && error.code === "BUILD_IN_PROGRESS"[\s\S]*?res.status\(409\)/);

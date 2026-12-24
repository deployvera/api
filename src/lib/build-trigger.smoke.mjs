import { appSource } from "./app-source.test-helper.mjs";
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

// Provider-side ordering belongs to Coolify; the API must forward a second
// request and treat exact-commit deduplication as an accepted queued outcome.
const { readFileSync } = await import('node:fs');
const { runInNewContext } = await import('node:vm');
const sourceText = readFileSync(new URL('./coolify.js', import.meta.url), 'utf8');
const triggerSource = sourceText.match(/export (async function triggerDeploy[\s\S]*?\n})\n\n(?:\/\/|let |export )/)[1];
class CoolifyError extends Error { constructor(status, message) { super(message); this.name = 'CoolifyError'; this.status = status; } }
for (const status of ['queued', 'in_progress', 'running']) {
  let requests = 0;
  const trigger = runInNewContext(`(${triggerSource})`, {
    CoolifyError, composeGate: async () => {}, repositoryRiskGate: async () => {}, buildPreflightGate: async () => null,
    getApplication: async () => ({ build_pack: 'nixpacks' }),
    listApplicationDeployments: async () => ({ deployments: [{ status }] }),
    request: async (path,options) => { if(path === "/deploy"){requests++;assert.equal(options.query.force,false);}else assert.equal(options.body.disable_build_cache,false); },
  });
  await trigger('app', { force: true });
  assert.equal(requests, 1, 'active provider build must be forwarded to Coolify for queueing');
}
for (const source of ['MANUAL', 'PUSH']) {
  let requests = 0;
  const trigger = runInNewContext(`(${triggerSource})`, {
    CoolifyError, composeGate: async () => {}, repositoryRiskGate: async () => {}, buildPreflightGate: async () => null,
    listApplicationDeployments: async () => [{ status: 'finished' }],
    getApplication: async () => ({git_branch:'main'}),
    request: async (path,options) => { if(path === '/deploy'){requests++;assert.equal(options.query.force,false);}else assert.equal(options.body.disable_build_cache,false); return { deployments: [{ deployment_uuid: 'phantom', message: 'Deployment already queued for this commit.' }] }; },
  });
  await trigger('app', { source, branch:'main' });
  assert.equal(requests, 1);
}
const entry = appSource;
assert.match(entry, /error.name === "CoolifyError" && error.code === "BUILD_IN_PROGRESS"[\s\S]*?res.status\(409\)/);
console.log('✓ provider-side active builds and exact-commit deduplication are accepted as queued');

// Yeni push eski derlemeyi, elle tetikleme yalnız kuyruktaki eski isteği iptal ettirir.
for (const [source, expected] of [['PUSH', 'building'], ['MANUAL', 'queued']]) {
  let sent = null;
  const trigger = runInNewContext(`(${triggerSource})`, {
    CoolifyError, composeGate: async () => {}, repositoryRiskGate: async () => {}, buildPreflightGate: async () => null,
    getApplication: async () => ({ git_branch: 'main' }), console: { warn() {} },
    request: async (path, options) => { if (path === '/deploy') sent = options.query.cancel_previous; return { deployments: [] }; },
  });
  await trigger('app', { source, branch: 'main' });
  assert.equal(sent, expected, source);
}
console.log('✓ a new push supersedes the older build; manual triggers only replace queued ones');

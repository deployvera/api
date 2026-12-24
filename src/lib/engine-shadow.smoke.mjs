import assert from "node:assert/strict";
import { createShadowTrigger, hasBuildEnv, shadowBuildBody, shadowConfig, shadowEligibility, workloadBody, workloadId } from "./engine-shadow.js";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const DEP = "0d1e2f30-1111-4222-8333-444455556666";
const TOKEN = "tok-SECRET-0123456789abcdef";
const deployment = (extra = {}) => ({
  id: DEP, coolify_app_uuid: "fake00000000000000000006", coolify_resource_kind: "APPLICATION", source_provider: "PUBLIC",
  repo_url: "https://github.com/acme/api.git", branch: "main", service_status: "ACTIVE", ...extra,
});
const build = (extra = {}) => ({
  deployment_uuid: "bld123456", status: "finished", commit: "a".repeat(40),
  started_at: "2026-12-21T11:58:00Z", finished_at: "2026-12-21T11:59:30Z", ...extra,
});
const app = (extra = {}) => ({ build_pack: "dockerfile", base_directory: "/", dockerfile_location: "/Dockerfile", ...extra });
const elig = (o = {}) => shadowEligibility({ deployment: deployment(o.d), app: app(o.a), builds: [build(o.b)], contained: o.contained, now: NOW });

// Eligibility rules
const ok = elig();
assert.equal(ok.ok, true);
assert.equal(ok.url, "https://github.com/acme/api");
assert.equal(ok.seconds, 90);
assert.equal(ok.strategy, "dockerfile");
assert.equal(elig({ a: { build_pack: "nixpacks" } }).strategy, "railpack");
assert.equal(elig({ a: { build_pack: "railpack" } }).strategy, "railpack");
for (const [name, o, reason] of [
  ["compose", { a: { build_pack: "dockercompose" } }, "unsupported_build_pack"],
  ["static", { a: { build_pack: "static" } }, "unsupported_build_pack"],
  ["image", { a: { build_pack: "dockerimage" } }, "unsupported_build_pack"],
  ["base dir", { a: { base_directory: "/web" } }, "unsupported_layout"],
  ["dockerfile path", { a: { dockerfile_location: "/docker/Dockerfile" } }, "unsupported_layout"],
  ["http", { d: { repo_url: "http://github.com/acme/api" } }, "not_https"],
  ["credentials in url", { d: { repo_url: "https://u:p@github.com/acme/api" } }, "not_https"],
  ["zip", { d: { source_provider: "ZIP" } }, "no_git_source"],
  ["suspended", { d: { service_status: "SUSPENDED" } }, "suspended_or_quarantined"],
  ["quarantined", { d: { quarantined_at: "2026-12-20" } }, "suspended_or_quarantined"],
  ["contained", { contained: true }, "suspended_or_quarantined"],
  ["service", { d: { coolify_resource_kind: "SERVICE" } }, "not_application"],
  ["no commit", { b: { commit: "HEAD" } }, "no_commit"],
  ["no duration", { b: { started_at: null, created_at: null } }, "no_duration"],
]) { const r = elig(o); assert.deepEqual([r.ok, r.reason], [false, reason], name); }
assert.equal(elig({ b: { status: "in_progress" } }).quiet, true);
assert.equal(elig({ b: { finished_at: "2026-12-21T10:00:00Z" } }).quiet, true); // stale
assert.equal(elig({ b: { status: "error" } }).status, "failed");
assert.equal(elig({ b: { status: "cancelled-by-user" } }).status, "cancelled");

// Build-time variables
assert.equal(hasBuildEnv([{ key: "A", is_buildtime: false, is_runtime: true }]), false);
assert.equal(hasBuildEnv([{ key: "A", is_buildtime: true }]), true);
assert.equal(hasBuildEnv([{ key: "A", is_buildtime: true, is_preview: true }]), false);
assert.equal(hasBuildEnv([]), false);

// Payloads
assert.equal(workloadId(DEP), "shadow-0d1e2f301111");
assert.deepEqual(workloadBody(ok, DEP), { id: "shadow-0d1e2f301111", replicas: 0, source: { kind: "git", url: "https://github.com/acme/api", ref: "main" }, spec: { strategy: "dockerfile" } });
assert.deepEqual(shadowBuildBody(ok), { ref: "a".repeat(40), external: { status: "finished", seconds: 90 } });
assert.equal(shadowBuildBody(ok, "gt").git_token, "gt");
assert.equal(shadowConfig({ ENGINE_SHADOW_ENABLED: "true", ENGINE_SHADOW_URL: "http://x", ENGINE_SHADOW_TOKEN: "t" }).enabled, true);
assert.equal(shadowConfig({ ENGINE_SHADOW_ENABLED: "true", ENGINE_SHADOW_URL: "http://x" }).enabled, false);
assert.equal(shadowConfig({ ENGINE_SHADOW_ENABLED: "1", ENGINE_SHADOW_URL: "http://x", ENGINE_SHADOW_TOKEN: "t" }).enabled, false);

// Flow (network and DB faked)
const env = { ENGINE_SHADOW_ENABLED: "true", ENGINE_SHADOW_URL: "http://10.20.0.1:18080", ENGINE_SHADOW_TOKEN: TOKEN };
function harness({ statuses = [201, 202], envs = [], claim, envOverride = {}, getEnvs, random, isPublicRepo } = {}) {
  const lines = [], requests = [], records = [];
  const queue = [...statuses];
  let claimed = null;
  const store = {
    claim: async (_id, b) => { const first = claimed !== b; claimed = b; return claim ?? { claimed: first, engine_workload_id: null, source_key: null }; },
    record: async (...a) => { records.push(a); },
  };
  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init.method, auth: init.headers.authorization, body: JSON.parse(init.body), timeout: Boolean(init.signal) });
    return { status: queue.shift() ?? 500, headers: new Headers() };
  };
  const trigger = createShadowTrigger({ env: { ...env, ...envOverride }, fetchImpl, store, log: (l) => lines.push(l), getEnvs: getEnvs ?? (async () => envs), ...(isPublicRepo ? { isPublicRepo } : { isPublicRepo: async () => false }), random });
  return { trigger, lines, requests, records };
}
const input = (o = {}) => ({ deployment: deployment(o.d), app: app(), builds: [build()], now: NOW, ...o });

{ // happy path: workload first, then the shadow build; Bearer + timeout signal on every call
  const h = harness();
  const r = await h.trigger(input());
  assert.equal(r.result, "queued");
  assert.deepEqual(h.requests.map((x) => `${x.method} ${x.url.replace("http://10.20.0.1:18080", "")}`), ["POST /v1/workloads", "POST /v1/workloads/shadow-0d1e2f301111/shadow-builds"]);
  assert.ok(h.requests.every((x) => x.auth === `Bearer ${TOKEN}` && x.timeout));
  assert.equal(await h.trigger(input()), null); // same build synced again: nothing sent
  assert.equal(h.requests.length, 2);
}
{ // disabled: zero work
  const h = harness({ envOverride: { ENGINE_SHADOW_ENABLED: "false" }, getEnvs: async () => { throw new Error("must not run"); } });
  assert.equal(await h.trigger(input()), null);
  assert.equal(h.requests.length + h.lines.length, 0);
}
{ // build-time variable: nothing reaches the engine
  const h = harness({ envs: [{ key: "K", is_buildtime: true }] });
  assert.equal((await h.trigger(input())).reason, "has_build_env");
  assert.equal(h.requests.length, 0);
}
{ // private repo on a connected provider
  const h = harness();
  assert.equal((await h.trigger(input({ d: { source_provider: "GITLAB", repo_url: "https://gitlab.com/a/b" } }))).reason, "private_no_token");
  assert.equal(h.requests.length, 0);
}
{ // GITHUB provider: proceeds only when the (mocked) ls-remote probe says public, probe runs after the cheaper rules
  let probes = 0;
  const gh = { source_provider: "GITHUB" };
  const pub = harness({ isPublicRepo: async (d) => { probes++; assert.equal(d.repo_url, "https://github.com/acme/api.git"); return true; } });
  assert.equal((await pub.trigger(input({ d: gh }))).result, "queued");
  assert.equal(probes, 1);
  const buildEnv = harness({ envs: [{ key: "K", is_buildtime: true }], isPublicRepo: async () => { probes++; return true; } });
  assert.equal((await buildEnv.trigger(input({ d: gh }))).reason, "has_build_env");
  assert.equal(probes, 1);
  const priv = harness({ isPublicRepo: async () => false });
  assert.equal((await priv.trigger(input({ d: gh }))).reason, "private_no_token");
  // default probe: GITLAB/GITEA never public, no network
  const def = createShadowTrigger({ env, fetchImpl: async () => { throw new Error("no network"); }, store: { claim: async () => ({ claimed: true }), record: async () => {} }, log: () => {}, getEnvs: async () => [] });
  assert.equal((await def(input({ d: { source_provider: "GITLAB", repo_url: "https://gitlab.com/a/b" } }))).reason, "private_no_token");
}
{ // 429 -> engine_busy, 4xx -> dropped
  const busy = harness({ statuses: [201, 429] });
  assert.equal((await busy.trigger(input())).reason, "engine_busy");
  const bad = harness({ statuses: [400] });
  assert.equal((await bad.trigger(input())).reason, "engine_400");
  assert.equal(bad.requests.length, 1);
}
{ // existing workload with a changed source -> PATCH, then the shadow build
  const h = harness({ statuses: [200, 202], claim: { claimed: true, engine_workload_id: "shadow-0d1e2f301111", source_key: "old" } });
  assert.equal((await h.trigger(input())).result, "queued");
  assert.deepEqual(h.requests.map((x) => x.method), ["PATCH", "POST"]);
}
{ // sampling and the local in-flight limit
  assert.equal((await harness({ envOverride: { ENGINE_SHADOW_SAMPLE: "0" }, random: () => 0 }).trigger(input())).reason, "sampled_out");
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = harness({ getEnvs: async () => { await gate; return []; } });
  const first = h.trigger(input());
  const second = await h.trigger(input({ builds: [build({ deployment_uuid: "bld999999" })] }));
  assert.equal(second.reason, "local_busy");
  release(); await first;
}
{ // infra failure skipped; network errors swallowed
  assert.equal((await harness().trigger(input({ skip: () => "source_infra" }))).reason, "source_infra");
  const boom = createShadowTrigger({ env, fetchImpl: async () => { throw Object.assign(new Error(`conn ${TOKEN}`), { name: "TimeoutError" }); }, store: { claim: async () => ({ claimed: true }), record: async () => {} }, log: () => {}, getEnvs: async () => [], isPublicRepo: async () => true });
  assert.equal((await boom(input())).reason, "timeout");
}

// The token (and URL) never appear in any log line, error messages included
{
  const lines = [];
  const leak = createShadowTrigger({ env, fetchImpl: async () => { throw new Error(`fetch ${TOKEN} ${env.ENGINE_SHADOW_URL}`); }, store: { claim: async () => ({ claimed: true }), record: async () => {} }, log: (l) => lines.push(l), getEnvs: async () => [], isPublicRepo: async () => true });
  await leak(input());
  const fine = harness({ statuses: [201, 202] });
  await fine.trigger(input({ builds: [build({ deployment_uuid: "bldABCDEF" })] }));
  for (const line of [...lines, ...fine.lines]) { assert.ok(!line.includes(TOKEN) && !line.includes("10.20.0.1"), line); JSON.parse(line); }
  assert.equal(lines.length, 1);
}
console.log("✓ engine-shadow smoke passed");

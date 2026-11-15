/**
 * Coolify token yedeği: birincil 401 dönerse yedek denenir ve süreç boyunca
 * çalışanda kalınır; yedek tanımsızsa 401 aynen yüzeye çıkar.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const child = `
import assert from "node:assert/strict";
const calls = [];
const warns = [];
console.warn = (...args) => warns.push(args.join(" "));
const good = process.env.GOOD_TOKEN;
globalThis.fetch = async (url, init) => {
  const auth = init.headers.Authorization;
  calls.push(auth);
  const ok = auth === "Bearer " + good;
  return new Response(JSON.stringify(ok ? { uuid: "app-1" } : { message: "Unauthenticated." }), {
    status: ok ? 200 : 401,
    headers: { "Content-Type": "application/json" },
  });
};
const coolify = await import("./coolify.js");
const scenario = process.env.SCENARIO;
if (scenario === "failover") {
  assert.deepEqual(await coolify.getApplication("app-1"), { uuid: "app-1" });
  assert.deepEqual(calls, ["Bearer primary", "Bearer backup"]);
  assert.equal(warns.length, 1);
  assert.ok(!warns.join(" ").includes("primary") && !warns.join(" ").includes("backup"));
  await coolify.getApplication("app-1");
  assert.deepEqual(calls.slice(2), ["Bearer backup"], "yedekte kalmalı");
} else if (scenario === "both-bad") {
  await assert.rejects(coolify.getApplication("app-1"), (e) => e.status === 401);
  assert.deepEqual(calls, ["Bearer primary", "Bearer backup"]);
  assert.equal(warns.length, 0);
} else if (scenario === "no-fallback") {
  await assert.rejects(coolify.getApplication("app-1"), (e) => e.status === 401);
  assert.deepEqual(calls, ["Bearer primary", "Bearer primary"].slice(0, calls.length));
  assert.ok(calls.every((c) => c === "Bearer primary"));
  assert.equal(warns.length, 0);
} else if (scenario === "primary-ok") {
  await coolify.getApplication("app-1");
  assert.deepEqual(calls, ["Bearer primary"]);
}
`;

const here = fileURLToPath(new URL(".", import.meta.url));
const base = {
  PATH: process.env.PATH,
  COOLIFY_URL: "http://coolify.invalid",
  COOLIFY_TOKEN: "primary",
  COOLIFY_SERVER_UUID: "srv",
};
const scenarios = {
  failover: { COOLIFY_TOKEN_FALLBACK: "backup", GOOD_TOKEN: "backup" },
  "both-bad": { COOLIFY_TOKEN_FALLBACK: "backup", GOOD_TOKEN: "none" },
  "no-fallback": { GOOD_TOKEN: "backup" },
  "primary-ok": { COOLIFY_TOKEN_FALLBACK: "backup", GOOD_TOKEN: "primary" },
};
for (const [name, env] of Object.entries(scenarios)) {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", child],
    { cwd: here, env: { ...base, ...env, SCENARIO: name }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
}
console.log("coolify token failover smoke ok");

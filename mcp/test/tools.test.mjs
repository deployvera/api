import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { connect, res, TOKEN } from "./helpers.mjs";
import { FAILURE_REASONS } from "../src/diagnosis.js";
import { parseApiUrl, loadConfig, ConfigError } from "../src/config.js";


test("list_projects sends bearer auth and returns compact projects", async () => {
  const { call, calls } = await connect(() => res(200, { status: "ok", deployments: [row] }));
  const r = await call("list_projects");
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  const out = JSON.parse(r.text);
  assert.equal(out.projects[0].live_url, "https://shop.nimbusapp.com");
  assert.ok(!("last_build" in out.projects[0]), "list rows carry no reliable build info");
  assert.ok(!r.text.includes(TOKEN));
});

test("env values are never returned by list_env_vars", async () => {
  const { call } = await connect(() => res(200, { envs: [{ uuid: "u1", key: "DB", value: "s3cr3t-value", is_buildtime: false, is_multiline: false }] }));
  assert.ok(!r.text.includes("s3cr3t-value"));
  assert.equal(JSON.parse(r.text).vars[0].has_value, true);
});

test("list_env_vars uses has_value from the API and masks a stray value", async () => {
  const { call } = await connect(() => res(200, { envs: [{ uuid: "u1", key: "A", has_value: false, value: "leak1234" }, { uuid: "u2", key: "B", has_value: true }] }));
  const v = JSON.parse(r.text).vars;
  assert.equal(v[0].has_value, false);
  assert.equal(v[1].has_value, true);
  assert.ok(!r.text.includes("leak1234"));
});

test("set_env_vars posts bulk, never echoes values, even from API errors", async () => {
  const { call, calls } = await connect(({ method, path }) => {
    if (path.endsWith("/envs/bulk")) return res(201, { saved: 2, skipped: [], applyMode: "RESTART", envs: [{ key: "A", value: "topsecret1" }] });
    if (path.endsWith("/envs/apply")) return res(200, { deployment: { status: "QUEUED" } });
  });
  assert.deepEqual(calls[0].body.vars, [{ key: "A", value: "topsecret1" }, { key: "B", value: "topsecret2" }]);
  assert.ok(calls.some((c) => c.path.endsWith("/envs/apply")));
  assert.ok(!r.text.includes("topsecret"));
  assert.equal(JSON.parse(r.text).applied, true);

  assert.ok(bad.isError);
  assert.ok(!bad.text.includes("topsecret1"));
});

test("set_env_vars with rebuild scope does not call apply; build_time is forwarded", async () => {
  const { call, calls } = await connect(({ path }) => path.endsWith("/bulk") ? res(201, { saved: 1, skipped: [], applyMode: "REBUILD" }) : undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.vars[0].buildTime, true);
  assert.match(JSON.parse(r.text).note, /deploy/);
});

test("set_env_vars rejects invalid key names client-side", async () => {
  const { call, calls } = await connect(() => res(200, {}));
  assert.ok(r.isError);
  assert.equal(calls.length, 0);
});

test("delete_env_var resolves key to uuid then deletes", async () => {
  const { call, calls } = await connect(({ method }) => method === "GET" ? res(200, { envs: [{ uuid: "u-7", key: "FOO", value: "v" }] }) : res(200, { envs: [] }));
  assert.equal(calls[1].method, "DELETE");
  assert.ok(!r.isError);
  assert.ok(miss.isError);
});

test("deploy triggers and discovers the new build id; commit_sha uses the commit route", async () => {
  let deployed = false;
  const { call, calls } = await connect(({ method, path }) => {
    if (method === "POST") { deployed = true; return res(200, { status: "Deployment triggered", deployment: { status: "QUEUED" } }); }
    return res(200, { builds: [{ id: deployed ? "new1" : "old1", status: deployed ? "queued" : "finished" }] });
  });
  assert.equal(out.build_id, "new1");
  assert.ok(bad.isError);
});

test("get_build wait polling terminates on terminal state", async () => {
  const seq = ["queued", "in_progress", "finished"];
  const { call, sleeps } = await connect(({ path }) => {
  });
  assert.equal(out.build.status, "finished");
  assert.equal(out.terminal, true);
  assert.deepEqual(sleeps, [5000, 5000]);
});

test("get_build wait polling stops at the timeout", async () => {
  assert.equal(out.timed_out, true);
  assert.deepEqual(sleeps, [5000, 5000, 2000]);
});

test("get_build_logs tails lines", async () => {
  const log = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  assert.equal(out.log, "line 47\nline 48\nline 49");
  assert.ok(over.isError);
});

test("error mapping", async () => {
  const cases = [
    [401, { code: "PAT_INVALID" }, /invalid, expired or revoked.*Settings > AI agent access/],
    [401, undefined, /invalid, expired or revoked/],
    [403, { code: "PAT_SCOPE_MISSING", scope: "deploy" }, /"deploy" permission/],
    [403, { code: "PAT_ROUTE_NOT_ALLOWED" }, /not available to API tokens/],
    [401, { code: "ACCOUNT_REAUTH_REQUIRED" }, /account verification/],
    [403, { code: "ADMIN_UNLOCK_REQUIRED" }, /belongs to an admin account/],
    [503, { code: "AUTH_UNAVAILABLE" }, /Retry later/],
    [404, { code: "DEPLOYMENT_NOT_FOUND" }, /list_projects/],
    [409, { code: "BUILD_IN_PROGRESS" }, /already in progress/],
    [500, { code: "X" }, /try again/i],
  ];
  for (const [status, body, re] of cases) {
    const r = await (await connect(() => res(status, body))).call("list_projects");
    assert.ok(r.isError, `${status}`);
    assert.match(r.text, re);
    assert.ok(!r.text.includes(TOKEN));
  }
  const rl = await (await connect(() => res(429, {}, { "retry-after": "42" }))).call("list_projects");
  assert.match(rl.text, /Retry in about 42 seconds/);
  const net = await (await connect(() => { throw new TypeError("fetch failed"); })).call("list_projects");
  assert.match(net.text, /Could not reach the DeployVera API at https:\/\/api\.example\.test/);
});

test("explain_build_failure maps every code in the API diagnosis", async () => {
  const src = new URL("../../src/lib/build-failure-diagnosis.js", import.meta.url);
  const codes = existsSync(src)
    ? [...readFileSync(src, "utf8").matchAll(/^\s*\["([a-z_]+)",\s*\//gm)].map((m) => m[1])
    : Object.keys(FAILURE_REASONS).filter((c) => c !== "unknown");
  assert.ok(codes.length >= 17, `parsed ${codes.length} codes`);
  for (const code of [...codes, "unknown"]) {
    assert.ok(FAILURE_REASONS[code], `no explanation for ${code}`);
    const log = "step 1\nstep 2\nboom";
    const { call } = await connect(({ path }) => path.endsWith("/builds")
    assert.equal(out.reason.code, code);
    assert.ok(out.reason.cause.length > 20);
    assert.ok(out.reason.fix_steps.length >= 2);
    assert.match(out.log_tail, /boom/);
  }
  // Unknown future code falls back; non-failed build is not "explained".
  assert.equal(JSON.parse(fine.text).failed, false);
});

test("get_project merges project, latest build and commit status", async () => {
  const { call } = await connect(({ path }) => {
    if (path.endsWith("/commit-status")) return res(200, { state: "behind", latest: "aaa", deployed: "bbb", branch: "main" });
    return res(200, { deployment: row });
  });
  assert.equal(out.commit_status.state, "behind");
});

test("rollback and cancel_build call the right routes", async () => {
  const { call, calls } = await connect(() => res(200, { deployment: { status: "QUEUED" } }));
});

test("tool annotations", async () => {
  const { client } = await connect(() => res(200, {}));
  const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
  assert.equal(tools.deploy.annotations.destructiveHint, true);
  assert.equal(tools.deploy.annotations.idempotentHint, false);
  assert.equal(tools.rollback.annotations.destructiveHint, true);
  assert.equal(tools.delete_env_var.annotations.destructiveHint, true);
  assert.equal(tools.list_projects.annotations.readOnlyHint, true);
});

  assert.equal(parseApiUrl("https://api.deployvera.com/api/"), "https://api.deployvera.com/api");
  assert.equal(parseApiUrl("http://localhost:8000/api"), "http://localhost:8000/api");
  assert.equal(parseApiUrl("http://127.0.0.1:8000/api"), "http://127.0.0.1:8000/api");
  assert.throws(() => parseApiUrl("ftp://localhost"), ConfigError);
  assert.throws(() => loadConfig({}), /DEPLOYVERA_TOKEN is not set/);
  assert.throws(() => loadConfig({ DEPLOYVERA_TOKEN: "abc" }), /dvp_ or dvo_ prefix/);
  const c = loadConfig({ DEPLOYVERA_TOKEN: TOKEN });
  assert.equal(c.baseUrl, "https://api.deployvera.com/api");
  assert.equal(loadConfig({ DEPLOYVERA_TOKEN: "dvo_OAUTHTOKEN0123456789" }).token, "dvo_OAUTHTOKEN0123456789");
});

test("every tool has a title, explicit hints and openWorldHint=false", async () => {
  const { client } = await connect(() => res(200, {}));
  const { tools } = await client.listTools();
  for (const t of tools) {
    assert.ok(t.title && t.title.length > 3, `${t.name} title`);
    assert.ok(t.annotations.readOnlyHint !== undefined || t.annotations.destructiveHint !== undefined, `${t.name} hints`);
  }
  const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  for (const n of ["list_projects", "get_project", "get_build", "get_build_logs", "explain_build_failure", "list_env_vars", "check_approval"]) assert.equal(by[n].readOnlyHint, true, n);
  // Directory rule: every tool that modifies or deletes data is destructiveHint=true (always prompts in Claude).
  for (const n of ["rollback", "delete_env_var", "deploy", "set_env_vars", "cancel_build"]) { assert.equal(by[n].readOnlyHint, false, n); assert.equal(by[n].destructiveHint, true, n); }
});

  internal_endpoint: "abc.internal:5432", password: "pw-leak-123", url: "postgres://u:pw-leak-123@h/db", connection_string: "postgres://x", username: "root" };

test("list_databases aggregates per service and never returns secret fields", async () => {
  const { call, calls } = await connect(({ path }) => {
    if (path === "/services") return res(200, { services: [{ id: "s1", label: "Shop", status: "ACTIVE" }, { id: "s2", label: "Blog", status: "ACTIVE" }] });
    if (path === "/services/s1/managed-databases") return res(200, { databases: [dbRow], quota: { used: 1, limit: 3 } });
    if (path === "/services/s2/managed-databases") return res(404, { code: "SERVICE_NOT_FOUND", status: "x" });
  });
  const r = await call("list_databases");
  const out = JSON.parse(r.text);
  assert.equal(out.count, 1);
  assert.deepEqual(Object.keys(out.databases[0]).sort(), ["created_at", "database_name", "engine", "id", "name", "service_id", "service_name", "service_status", "status"]);
  assert.equal(out.databases[0].service_name, "Shop");
  for (const leak of ["pw-leak-123", "postgres://", "internal", "root"]) assert.ok(!r.text.includes(leak), leak);
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("get_database_logs tails sanitized logs and passes lines", async () => {
  const { call, calls } = await connect(() => res(200, { status: "ok", logs: "a\nb\nc\nd", lines: 2, fetchedAt: "2026-01-01T00:00:00Z" }));
  assert.match(calls[0].query, /lines=2/);
  assert.equal(JSON.parse(r.text).log, "c\nd");
  assert.ok(!r.text.includes(TOKEN));
});

test("get_project includes compact databases without secrets", async () => {
  const { call } = await connect(({ path }) => {
    if (path === "/services/s1/managed-databases") return res(200, { databases: [dbRow] });
    return res(404, { code: "X", status: "x" });
  });
  assert.ok(!r.text.includes("pw-leak-123") && !r.text.includes("internal"));
});

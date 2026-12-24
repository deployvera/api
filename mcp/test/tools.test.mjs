import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { connect, res, TOKEN } from "./helpers.mjs";
import { FAILURE_REASONS } from "../src/diagnosis.js";
import { parseApiUrl, loadConfig, ConfigError } from "../src/config.js";

const row = { id: "11111111-1111-4111-8111-111111111111", name: "shop", status: "LIVE", domain: "shop.nimbusapp.com", custom_domain: null, repo_url: "https://github.com/a/b", branch: "main", auto_deploy: true, coolify_resource_kind: "APPLICATION", latest_build: { id: "b9", status: "finished", commit: "abc1234", finishedAt: "2026-01-01T00:00:00Z" } };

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
  const r = await call("list_env_vars", { project_id: "11111111-1111-4111-8111-111111111111" });
  assert.ok(!r.text.includes("s3cr3t-value"));
  assert.equal(JSON.parse(r.text).vars[0].has_value, true);
});

test("list_env_vars uses has_value from the API and masks a stray value", async () => {
  const { call } = await connect(() => res(200, { envs: [{ uuid: "u1", key: "A", has_value: false, value: "leak1234" }, { uuid: "u2", key: "B", has_value: true }] }));
  const r = await call("list_env_vars", { project_id: "11111111-1111-4111-8111-111111111111" });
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
  const r = await call("set_env_vars", { project_id: "11111111-1111-4111-8111-111111111111", vars: { A: "topsecret1", B: "topsecret2" }, apply: true });
  assert.deepEqual(calls[0].body.vars, [{ key: "A", value: "topsecret1" }, { key: "B", value: "topsecret2" }]);
  assert.ok(calls.some((c) => c.path.endsWith("/envs/apply")));
  assert.ok(!r.text.includes("topsecret"));
  assert.equal(JSON.parse(r.text).applied, true);

  const bad = await (await connect(() => res(400, { status: "bad value topsecret1 here", code: "X" }))).call("set_env_vars", { project_id: "11111111-1111-4111-8111-111111111111", vars: { A: "topsecret1" } });
  assert.ok(bad.isError);
  assert.ok(!bad.text.includes("topsecret1"));
});

test("set_env_vars with rebuild scope does not call apply; build_time is forwarded", async () => {
  const { call, calls } = await connect(({ path }) => path.endsWith("/bulk") ? res(201, { saved: 1, skipped: [], applyMode: "REBUILD" }) : undefined);
  const r = await call("set_env_vars", { project_id: "11111111-1111-4111-8111-111111111111", vars: { NEXT_PUBLIC_X: "v" }, build_time: true, apply: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.vars[0].buildTime, true);
  assert.match(JSON.parse(r.text).note, /deploy/);
});

test("set_env_vars overwrite needs approval: shows the link, then sends approval_id as header", async () => {
  const APR = { code: "APPROVAL_REQUIRED", approvalId: "apr_abc123", approvalUrl: "https://deployvera.com/approve/apr_abc123", expiresAt: "2026-11-15T12:10:00Z", action: { kind: "set_env_bulk", projectName: "app", detail: "A ortam değişkenleri yazılacak (değerler gösterilmez)" } };
  const { call, calls } = await connect(({ headers }) => headers["X-DeployVera-Approval"] ? res(201, { saved: 1, skipped: [], applyMode: "RESTART", envs: [] }) : res(403, APR));
  const args = { project_id: "11111111-1111-4111-8111-111111111111", vars: { A: "topsecret1" } };
  const first = await call("set_env_vars", args);
  assert.ok(!first.isError);
  assert.ok(first.text.includes("apr_abc123") && first.text.includes("/approve/apr_abc123"));
  assert.ok(!first.text.includes("topsecret1"));
  const second = await call("set_env_vars", { ...args, approval_id: "apr_abc123" });
  assert.ok(!second.isError);
  assert.equal(calls[1].headers["X-DeployVera-Approval"], "apr_abc123");
});

test("set_env_vars apply=true: restart approval required -> variables stay saved and the note points to deploy", async () => {
  const { call } = await connect(({ path }) => path.endsWith("/envs/bulk")
    ? res(201, { saved: 1, skipped: [], applyMode: "RESTART", envs: [] })
    : res(403, { code: "APPROVAL_REQUIRED", approvalId: "apr_x1", approvalUrl: "https://deployvera.com/approve/apr_x1", action: { kind: "apply_env", detail: "x" } }));
  const r = await call("set_env_vars", { project_id: "11111111-1111-4111-8111-111111111111", vars: { A: "v" }, apply: true });
  assert.ok(!r.isError);
  const out = JSON.parse(r.text);
  assert.equal(out.applied, false);
  assert.match(out.note, /deploy/);
});

test("set_env_vars rejects invalid key names client-side", async () => {
  const { call, calls } = await connect(() => res(200, {}));
  const r = await call("set_env_vars", { project_id: "11111111-1111-4111-8111-111111111111", vars: { "1BAD": "x" } });
  assert.ok(r.isError);
  assert.equal(calls.length, 0);
});

test("delete_env_var resolves key to uuid then deletes", async () => {
  const { call, calls } = await connect(({ method }) => method === "GET" ? res(200, { envs: [{ uuid: "u-7", key: "FOO", value: "v" }] }) : res(200, { envs: [] }));
  const r = await call("delete_env_var", { project_id: "11111111-1111-4111-8111-111111111111", key: "FOO" });
  assert.equal(calls[1].method, "DELETE");
  assert.equal(calls[1].path, "/deployments/11111111-1111-4111-8111-111111111111/envs/u-7");
  assert.ok(!r.isError);
  const miss = await (await connect(() => res(200, { envs: [] }))).call("delete_env_var", { project_id: "11111111-1111-4111-8111-111111111111", key: "NOPE" });
  assert.ok(miss.isError);
});

test("deploy triggers and discovers the new build id; commit_sha uses the commit route", async () => {
  let deployed = false;
  const { call, calls } = await connect(({ method, path }) => {
    if (method === "POST") { deployed = true; return res(200, { status: "Deployment triggered", deployment: { status: "QUEUED" } }); }
    return res(200, { builds: [{ id: deployed ? "new1" : "old1", status: deployed ? "queued" : "finished" }] });
  });
  const out = JSON.parse((await call("deploy", { project_id: "11111111-1111-4111-8111-111111111111" })).text);
  assert.equal(out.build_id, "new1");
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/deployments/11111111-1111-4111-8111-111111111111/deploy"));
  await call("deploy", { project_id: "11111111-1111-4111-8111-111111111111", commit_sha: "abc1234" });
  assert.ok(calls.some((c) => c.path === "/deployments/11111111-1111-4111-8111-111111111111/repository-commits/abc1234/deploy"));
  const bad = await call("deploy", { project_id: "11111111-1111-4111-8111-111111111111", commit_sha: "zz; rm" });
  assert.ok(bad.isError);
});

test("get_build wait polling terminates on terminal state", async () => {
  const seq = ["queued", "in_progress", "finished"];
  const { call, sleeps } = await connect(({ path }) => {
    if (path === "/deployments/11111111-1111-4111-8111-111111111111/builds") return res(200, { builds: [{ id: "buildone01" }] });
    return res(200, { build: { id: "buildone01", status: seq.length > 1 ? seq.shift() : seq[0] } });
  });
  const out = JSON.parse((await call("get_build", { project_id: "11111111-1111-4111-8111-111111111111", wait_seconds: 120 })).text);
  assert.equal(out.build.status, "finished");
  assert.equal(out.terminal, true);
  assert.deepEqual(sleeps, [5000, 5000]);
});

test("get_build wait polling stops at the timeout", async () => {
  const { call, sleeps } = await connect(() => res(200, { build: { id: "buildone01", status: "in_progress" } }));
  const out = JSON.parse((await call("get_build", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01", wait_seconds: 12 })).text);
  assert.equal(out.timed_out, true);
  assert.deepEqual(sleeps, [5000, 5000, 2000]);
});

test("get_build_logs tails lines", async () => {
  const log = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const { call } = await connect(({ path }) => path.endsWith("/builds") ? res(200, { builds: [{ id: "buildone01" }] }) : res(200, { build: { id: "buildone01", status: "failed", log } }));
  const out = JSON.parse((await call("get_build_logs", { project_id: "11111111-1111-4111-8111-111111111111", tail: 3 })).text);
  assert.equal(out.log, "line 47\nline 48\nline 49");
  const over = await call("get_build_logs", { project_id: "11111111-1111-4111-8111-111111111111", tail: 5000 });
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
      ? res(200, { builds: [{ id: "buildone01" }] })
      : res(200, { build: { id: "buildone01", status: "failed", failureDiagnosis: { code, confidence: "detected" }, log } }));
    const out = JSON.parse((await call("explain_build_failure", { project_id: "11111111-1111-4111-8111-111111111111" })).text);
    assert.equal(out.reason.code, code);
    assert.ok(out.reason.cause.length > 20);
    assert.ok(out.reason.fix_steps.length >= 2);
    assert.match(out.log_tail, /boom/);
  }
  // Unknown future code falls back; non-failed build is not "explained".
  const { call } = await connect(({ path }) => res(200, { build: { id: "buildone01", status: "failed", failureDiagnosis: { code: "brand_new" }, log: "" } }));
  assert.equal(JSON.parse((await call("explain_build_failure", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01" })).text).reason.code, "unknown");
  const fine = await (await connect(() => res(200, { build: { id: "buildone01", status: "finished" } }))).call("explain_build_failure", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01" });
  assert.equal(JSON.parse(fine.text).failed, false);
});

test("get_project merges project, latest build and commit status", async () => {
  const { call } = await connect(({ path }) => {
    if (path.endsWith("/commit-status")) return res(200, { state: "behind", latest: "aaa", deployed: "bbb", branch: "main" });
    if (path.endsWith("/builds")) return res(200, { builds: [{ id: "buildone01", status: "finished" }] });
    return res(200, { deployment: row });
  });
  const out = JSON.parse((await call("get_project", { project_id: "11111111-1111-4111-8111-111111111111" })).text);
  assert.equal(out.commit_status.state, "behind");
  assert.equal(out.latest_build.id, "buildone01");
});

test("rollback and cancel_build call the right routes", async () => {
  const { call, calls } = await connect(() => res(200, { deployment: { status: "QUEUED" } }));
  await call("rollback", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01" });
  await call("cancel_build", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildtwo02" });
  await call("rollback", { project_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(calls[0].path, "/deployments/11111111-1111-4111-8111-111111111111/builds/buildone01/rollback");
  assert.equal(calls[1].path, "/deployments/11111111-1111-4111-8111-111111111111/builds/buildtwo02/cancel");
  // No build_id = the previous known-good build, resolved by the API.
  assert.equal(calls[2].path, "/deployments/11111111-1111-4111-8111-111111111111/builds/previous/rollback");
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

test("config: https only by default, localhost http allowed, LAN http is opt-in", () => {
  assert.equal(parseApiUrl("https://api.deployvera.com/api/"), "https://api.deployvera.com/api");
  assert.equal(parseApiUrl("http://localhost:8000/api"), "http://localhost:8000/api");
  assert.equal(parseApiUrl("http://127.0.0.1:8000/api"), "http://127.0.0.1:8000/api");
  const lanApi = "http://api.workspace.192.168.10.47.sslip.io/api";
  assert.throws(() => parseApiUrl(lanApi), ConfigError);
  assert.throws(() => parseApiUrl(lanApi, { DEPLOYVERA_ALLOW_HTTP: "false" }), ConfigError);
  assert.equal(parseApiUrl(lanApi, { DEPLOYVERA_ALLOW_HTTP: "true" }), lanApi);
  assert.equal(parseApiUrl(lanApi, { INTERNAL_MODE: "true" }), lanApi);
  assert.throws(() => parseApiUrl("ftp://localhost"), ConfigError);
  assert.throws(() => loadConfig({}), /DEPLOYVERA_TOKEN is not set/);
  assert.throws(() => loadConfig({ DEPLOYVERA_TOKEN: "abc" }), /dvp_ or dvo_ prefix/);
  const c = loadConfig({ DEPLOYVERA_TOKEN: TOKEN });
  assert.equal(c.baseUrl, "https://api.deployvera.com/api");
  assert.throws(() => loadConfig({ DEPLOYVERA_TOKEN: TOKEN, DEPLOYVERA_API_URL: lanApi }), ConfigError);
  assert.equal(loadConfig({ DEPLOYVERA_TOKEN: TOKEN, DEPLOYVERA_API_URL: lanApi, INTERNAL_MODE: "true" }).baseUrl, lanApi);
  assert.equal(loadConfig({ DEPLOYVERA_TOKEN: "dvo_OAUTHTOKEN0123456789" }).token, "dvo_OAUTHTOKEN0123456789");
});

test("every tool has a title, explicit hints and openWorldHint=false", async () => {
  const { client } = await connect(() => res(200, {}));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 22);
  for (const t of tools) {
    assert.ok(t.title && t.title.length > 3, `${t.name} title`);
    assert.ok(t.annotations.readOnlyHint !== undefined || t.annotations.destructiveHint !== undefined, `${t.name} hints`);
    assert.equal(t.annotations.openWorldHint, t.name === "report_to_deployvera", `${t.name} openWorldHint`);
  }
  const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  for (const n of ["list_projects", "get_project", "get_build", "get_build_logs", "explain_build_failure", "list_env_vars", "check_approval"]) assert.equal(by[n].readOnlyHint, true, n);
  // Directory rule: every tool that modifies or deletes data is destructiveHint=true (always prompts in Claude).
  for (const n of ["rollback", "delete_env_var", "deploy", "set_env_vars", "cancel_build"]) { assert.equal(by[n].readOnlyHint, false, n); assert.equal(by[n].destructiveHint, true, n); }
});

const dbRow = { id: "22222222-2222-4222-8222-222222222222", service_id: "s1", name: "main-db", engine: "POSTGRESQL", database_name: "app", status: "RUNNING", created_at: "2026-01-01T00:00:00Z",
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
  const r = await call("get_database_logs", { database_id: "22222222-2222-4222-8222-222222222222", tail: 2 });
  assert.equal(calls[0].path, "/managed-databases/22222222-2222-4222-8222-222222222222/logs");
  assert.match(calls[0].query, /lines=2/);
  assert.equal(JSON.parse(r.text).log, "c\nd");
  assert.ok(!r.text.includes(TOKEN));
});

test("get_project includes compact databases without secrets", async () => {
  const { call } = await connect(({ path }) => {
    if (path === "/deployments/11111111-1111-4111-8111-111111111111") return res(200, { deployment: { ...row, service_id: "s1" } });
    if (path === "/services/s1/managed-databases") return res(200, { databases: [dbRow] });
    return res(404, { code: "X", status: "x" });
  });
  const r = await call("get_project", { project_id: "11111111-1111-4111-8111-111111111111" });
  assert.deepEqual(JSON.parse(r.text).databases, [{ id: "22222222-2222-4222-8222-222222222222", name: "main-db", engine: "POSTGRESQL", status: "RUNNING" }]);
  assert.ok(!r.text.includes("pw-leak-123") && !r.text.includes("internal"));
});

// Güvenlik: kimlikler API yoluna eklenmeden önce kesin desenle doğrulanır (".." yolu değiştirmemeli).
test("ids are validated strictly so path segments cannot be reshaped", async () => {
  const { call, calls } = await connect(() => res(200, { build: { id: "x", status: "finished" } }));
  const D = "11111111-1111-4111-8111-111111111111";
  for (const bad of ["..", "../admin", "a/b", "d1", "%2e%2e", "", D + "/../x"]) {
    for (const tool of ["get_project", "get_build", "deploy", "list_env_vars"]) {
      const out = await call(tool, { project_id: bad });
      assert.match(out.text, /Project id must be a UUID|Invalid arguments|Input validation/, `${tool} ${bad}`);
    }
  }
  for (const bad of ["..", "a/b", "b1", "x".repeat(101), "id with space", "../../x"]) {
    assert.match((await call("get_build", { project_id: D, build_id: bad })).text, /Build id must be|Input validation|Invalid arguments/, bad);
    assert.match((await call("rollback", { project_id: D, build_id: bad })).text, /Build id must be|Input validation|Invalid arguments/, bad);
  }
  assert.match((await call("get_database_logs", { database_id: ".." })).text, /UUID|Input validation|Invalid arguments/);
  assert.equal(calls.length, 0, "geçersiz kimlikle hiçbir API isteği atılmamalı");
});

const FEEDBACK = { kind: "friction", severity: "medium", summary: "deploy returned vague error", details: "The deploy tool returned an unclear message after a failed build.", tool_name: "deploy", error_code: "BUILD_FAILED", what_was_tried: "Retried twice", suggestion: "Name the failing step", client: "Claude", can_follow_up: true };

test("report_to_deployvera posts to /mcp-feedback with the new fields and masks secrets and e-mail addresses", async () => {
  const { call, calls } = await connect(() => res(201, { status: "Feedback received", duplicate: false, ticket: { id: "t-1", number: 7 } }));
  const r = await call("report_to_deployvera", {
    ...FEEDBACK,
    details: `Failed with Authorization: Bearer abcdefghijklmnop1234 and DATABASE_URL=postgres://u:pw123456@h/db, mail me at dev@example.com, token=abc123secret, key dvp_ABCDEFGHIJKL1234 ${TOKEN}`,
  });
  assert.ok(!r.isError, r.text);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/mcp-feedback");
  const sent = JSON.stringify(calls[0].body);
  for (const leak of ["abcdefghijklmnop1234", "pw123456", "dev@example.com", "abc123secret", "dvp_ABCDEFGHIJKL1234", TOKEN]) assert.ok(!sent.includes(leak), `leaked ${leak}`);
  assert.equal(calls[0].body.kind, "friction");
  assert.equal(calls[0].body.can_follow_up, true);
  assert.equal(JSON.parse(r.text).status, "created");
});

test("report_to_deployvera validates kind, severity and length before calling the API", async () => {
  const { call, calls, client } = await connect(() => res(201, { ticket: { id: "t" } }));
  assert.ok((await call("report_to_deployvera", { ...FEEDBACK, kind: "issue" })).isError);
  assert.ok((await call("report_to_deployvera", { ...FEEDBACK, severity: "critical" })).isError);
  assert.ok((await call("report_to_deployvera", { ...FEEDBACK, summary: "x".repeat(141) })).isError);
  assert.ok((await call("report_to_deployvera", { ...FEEDBACK, tool_name: "bad name!" })).isError);
  assert.equal(calls.length, 0);
  const { tools } = await client.listTools();
  const t = tools.find((x) => x.name === "report_to_deployvera");
  assert.match(t.description, /user agrees/i);
  assert.match(t.description, /NEVER include secrets/);
  assert.deepEqual(t.inputSchema.properties.kind.enum, ["bug", "friction", "suggestion", "docs_gap", "feature_request", "praise"]);
});

test("report_to_deployvera reports duplicates, rate limits and 401 without claiming a fix", async () => {
  const dup = await connect(() => res(200, { duplicate: true, ticket: { id: "t-1" } }));
  assert.equal(JSON.parse((await dup.call("report_to_deployvera", FEEDBACK)).text).status, "duplicate");
  const limited = await connect(() => res(429, { status: "Feedback limit reached", code: "FEEDBACK_RATE_LIMITED" }));
  assert.ok((await limited.call("report_to_deployvera", FEEDBACK)).isError);
  const unauth = await connect(() => res(401, { status: "Unauthorized", code: "UNAUTHORIZED" }));
  assert.ok((await unauth.call("report_to_deployvera", FEEDBACK)).isError);
});

test("server instructions contain the feedback section", async () => {
  const { client } = await connect(() => res(200, {}));
  const text = client.getInstructions();
  assert.match(text, /Feedback:/);
  assert.match(text, /only after they agree/);
  assert.match(text, /Never send secrets/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttp, shutdown } from "../src/http.js";
import { connect, res, BASE } from "./helpers.mjs";

const PRM_URL = "https://mcp.deployvera.com/.well-known/oauth-protected-resource";
const CHALLENGE = `Bearer resource_metadata="${PRM_URL}", scope="read deploy env support"`;
const OAUTH = "dvo_OAUTHTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const APR = { code: "APPROVAL_REQUIRED", approvalId: "apr_abc123", approvalUrl: "https://deployvera.com/approve/apr_abc123", expiresAt: "2026-11-15T12:10:00Z", action: { kind: "rollback", projectName: "my-app", detail: "Build abc1234 sürümüne geri dönülecek" } };

async function boot(routes) {
  const calls = [];
  const fetch = async (url, init) => { const u = new URL(url); const c = { method: init.method, path: u.pathname.replace("/api", ""), headers: init.headers }; calls.push(c); return routes(c); };
  const server = await startHttp({ port: 0, host: "127.0.0.1", baseUrl: BASE, fetch, log: () => {} });
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => shutdown(server) };
}

test("PRM served at both well-known paths", async () => {
  const h = await boot(() => res(200, {}));
  try {
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await fetch(h.url + p);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), {
        resource: "https://mcp.deployvera.com/mcp",
        authorization_servers: ["https://api.deployvera.com"],
        scopes_supported: ["read", "deploy", "env", "support"],
        bearer_methods_supported: ["header"],
        resource_documentation: "https://github.com/deployvera/deployvera-mcp",
      });
    }
  } finally { await h.close(); }
});

test("401 for missing/malformed token carries the resource_metadata challenge", async () => {
  const h = await boot(() => res(200, {}));
  try {
    const r = await fetch(`${h.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), CHALLENGE);
  } finally { await h.close(); }
});

for (const [name, status, body] of [["PAT_INVALID", 401, { code: "PAT_INVALID" }], ["PAT_DISABLED", 403, { code: "PAT_DISABLED" }]]) {
  test(`API ${name} for the forwarded dvo_ token -> HTTP 401 + challenge`, async () => {
    const h = await boot(() => res(status, body));
    try {
      const client = new Client({ name: "t", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${OAUTH}` } } }));
      // initialize does not touch the API; a tool call does.
      const r = await fetch(`${h.url}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${OAUTH}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } }) });
      assert.equal(r.status, 401);
      assert.equal(r.headers.get("www-authenticate"), CHALLENGE);
      assert.ok(h.calls.every((c) => c.headers.Authorization === `Bearer ${OAUTH}`));
      await client.close();
    } finally { await h.close(); }
  });
}

test("a dvo_ token is accepted and works; other API errors stay tool errors (HTTP 200)", async () => {
  const h = await boot((c) => (c.path === "/deployments" ? res(200, { deployments: [] }) : res(404, { code: "NOT_FOUND" })));
  try {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${OAUTH}` } } }));
    const ok = await client.callTool({ name: "list_projects", arguments: {} });
    assert.ok(!ok.isError);
    const bad = await client.callTool({ name: "get_project", arguments: { project_id: "x" } });
    assert.ok(bad.isError);
    await client.close();
  } finally { await h.close(); }
});

test("approval fallback: result (not error) with URL, expiry and approval_id; no server->client elicitation", async () => {
  const { call, calls } = await connect(() => res(403, APR));
  const r = await call("rollback", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01" });
  assert.ok(!r.isError);
  assert.match(r.text, /https:\/\/deployvera\.com\/approve\/apr_abc123/);
  assert.match(r.text, /2026-11-15T12:10:00Z/);
  assert.match(r.text, /approval_id="apr_abc123"/);
  assert.match(r.text, /Bu işlem için kullanıcı onayı gerekiyor/);
  assert.match(r.text, /needs the user's approval/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["X-DeployVera-Approval"], undefined);
});

test("approval fallback works for delete_env_var and deploy", async () => {
  const envs = res(200, { envs: [{ key: "DATABASE_URL", uuid: "u1" }] });
  const a = await connect((c) => (c.method === "GET" ? envs : res(403, APR)));
  assert.match((await a.call("delete_env_var", { project_id: "11111111-1111-4111-8111-111111111111", key: "DATABASE_URL" })).text, /apr_abc123/);
  const b = await connect((c) => (c.method === "GET" ? res(200, { builds: [] }) : res(403, APR)));
  assert.match((await b.call("deploy", { project_id: "11111111-1111-4111-8111-111111111111" })).text, /apr_abc123/);
});

test("retry with approval_id sends X-DeployVera-Approval", async () => {
  const mk = (extra) => (c) => (c.method === "GET" ? res(200, { builds: [{ id: "b9" }], envs: [{ key: "K", uuid: "u1" }] }) : res(200, { deployment: { status: "QUEUED" }, ...extra }));
  const r = await connect(mk());
  const out = await r.call("rollback", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01", approval_id: "apr_abc123" });
  assert.ok(!out.isError);
  assert.equal(r.calls.at(-1).headers["X-DeployVera-Approval"], "apr_abc123");
  const d = await connect(mk());
  await d.call("deploy", { project_id: "11111111-1111-4111-8111-111111111111", approval_id: "apr_abc123" });
  assert.equal(d.calls.find((c) => c.method === "POST").headers["X-DeployVera-Approval"], "apr_abc123");
  const e = await connect(mk());
  await e.call("delete_env_var", { project_id: "11111111-1111-4111-8111-111111111111", key: "K", approval_id: "apr_abc123" });
  assert.equal(e.calls.find((c) => c.method === "DELETE").headers["X-DeployVera-Approval"], "apr_abc123");
});

test("approval error codes map to clear messages", async () => {
  const cases = { APPROVAL_PENDING: /still pending/, APPROVAL_DENIED: /denied/, APPROVAL_EXPIRED: /expired/, APPROVAL_INVALID: /does not match/ };
  for (const [code, re] of Object.entries(cases)) {
    const { call } = await connect(() => res(403, { code }));
    const r = await call("rollback", { project_id: "11111111-1111-4111-8111-111111111111", build_id: "buildone01", approval_id: "apr_abc123" });
    assert.ok(r.isError, code);
    assert.match(r.text, re, code);
  }
});

test("COMMIT_DEPLOY_UNSUPPORTED maps to a clear message", async () => {
  const { call } = await connect(() => res(409, { code: "COMMIT_DEPLOY_UNSUPPORTED" }));
  const r = await call("deploy", { project_id: "11111111-1111-4111-8111-111111111111", commit_sha: "abcdef1" });
  assert.ok(r.isError);
  assert.match(r.text, /public repository source.*without commit_sha/);
});

test("check_approval reads /approvals/:id/status", async () => {
  const { call, calls } = await connect(() => res(200, { status: "approved" }));
  const r = await call("check_approval", { approval_id: "apr_abc123" });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].path, "/approvals/apr_abc123/status");
  assert.match(r.text, /"status": "approved"/);
  assert.match(r.text, /approval_id/);
});

test("stateless HTTP cannot do URL elicitation: no client capabilities, no server->client request channel", async () => {
  const h = await boot(() => res(200, {}));
  try {
    // A tools/call POST is served by a fresh server that never saw initialize.
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: { url: {} } }, clientInfo: { name: "t", version: "0" } } };
    const hdr = { Authorization: `Bearer ${OAUTH}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    assert.equal((await fetch(`${h.url}/mcp`, { method: "POST", headers: hdr, body: JSON.stringify(init) })).status, 200);
    // Standalone SSE channel (needed for server->client requests) is refused.
    assert.equal((await fetch(`${h.url}/mcp`, { method: "GET", headers: { ...hdr, accept: "text/event-stream" } })).status, 405);
  } finally { await h.close(); }
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttp, shutdown, loadHttpConfig } from "../src/http.js";
import { res, BASE } from "./helpers.mjs";

const T1 = "dvp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1111";
const T2 = "dvp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2222";

async function boot() {
  const apiCalls = [];
  const logs = [];
  const fetch = async (url, init) => {
    apiCalls.push({ path: new URL(url).pathname, auth: init.headers.Authorization });
    return res(200, { status: "ok", deployments: [] });
  };
  const server = await startHttp({ port: 0, host: "127.0.0.1", baseUrl: BASE, fetch, log: (l) => logs.push(l) });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { server, url, apiCalls, logs, close: () => shutdown(server) };
}

const mcpClient = async (url, token) => {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
};

test("POST /mcp without a valid bearer token -> 401 + WWW-Authenticate", async () => {
  const h = await boot();
  try {
    for (const headers of [{}, { Authorization: "Bearer nope" }, { Authorization: "Basic abc" }]) {
      const r = await fetch(`${h.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: "{}" });
      assert.equal(r.status, 401);
      assert.equal(r.headers.get("www-authenticate"), 'Bearer resource_metadata="https://mcp.deployvera.com/.well-known/oauth-protected-resource", scope="read deploy env support"');
      assert.match((await r.json()).message, /Yapay zekâ ajanı erişimi/);
    }
    assert.equal(h.apiCalls.length, 0);
  } finally { await h.close(); }
});

test("initialize + tools/list over HTTP returns 22 tools", async () => {
  const h = await boot();
  try {
    const client = await mcpClient(h.url, T1);
    assert.equal((await client.listTools()).tools.length, 22);
    await client.close();
  } finally { await h.close(); }
});

test("tool call forwards the caller's token; concurrent clients never cross", async () => {
  const h = await boot();
  try {
    const [a, b] = await Promise.all([mcpClient(h.url, T1), mcpClient(h.url, T2)]);
    await Promise.all([1, 2, 3, 4, 5].flatMap(() => [a.callTool({ name: "list_projects", arguments: {} }), b.callTool({ name: "list_projects", arguments: {} })]));
    const seen = new Set(h.apiCalls.map((c) => c.auth));
    assert.deepEqual([...seen].sort(), [`Bearer ${T1}`, `Bearer ${T2}`]);
    assert.equal(h.apiCalls.length, 10);
    assert.equal(h.apiCalls.filter((c) => c.auth === `Bearer ${T1}`).length, 5);
    await a.close(); await b.close();
  } finally { await h.close(); }
});

test("/healthz, / , GET/DELETE /mcp, unknown path", async () => {
  const h = await boot();
  try {
    const hz = await fetch(`${h.url}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { status: "ok", version: "0.7.0" });
    const root = await fetch(`${h.url}/`);
    assert.equal(root.status, 200);
    assert.match(await root.text(), /deployvera\.com/);
    for (const method of ["GET", "DELETE"]) {
      const r = await fetch(`${h.url}/mcp`, { method, headers: { Authorization: `Bearer ${T1}` } });
      assert.equal(r.status, 405);
      assert.equal((await r.json()).jsonrpc, "2.0");
    }
    assert.equal((await fetch(`${h.url}/nope`)).status, 404);
  } finally { await h.close(); }
});

test("brand icons are public, cacheable, and / links them", async () => {
  const h = await boot();
  try {
    for (const [path, type] of [["/favicon.ico", "image/x-icon"], ["/favicon.png", "image/png"], ["/apple-touch-icon.png", "image/png"], ["/icon.svg", "image/svg+xml"]]) {
      const r = await fetch(`${h.url}${path}`);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers.get("content-type"), type, path);
      assert.equal(r.headers.get("cache-control"), "public, max-age=86400", path);
      assert.ok((await r.arrayBuffer()).byteLength > 0, path);
    }
    const ico = Buffer.from(await (await fetch(`${h.url}/favicon.ico`)).arrayBuffer());
    assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0]);
    const root = await fetch(`${h.url}/`);
    const html = await root.text();
    assert.match(root.headers.get("content-type"), /^text\/html/);
    assert.match(html, /<title>DeployVera MCP<\/title>/);
    assert.match(html, /<link rel="icon" href="\/favicon\.png" sizes="512x512">/);
    assert.match(html, /<link rel="icon" href="\/icon\.svg" type="image\/svg\+xml">/);
    assert.match(html, /https:\/\/deployvera\.com\/docs\/en\/mcp/);
    // /mcp is unchanged: still auth-gated with the same challenge.
    const mcp = await fetch(`${h.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(mcp.status, 401);
    assert.match(mcp.headers.get("www-authenticate"), /resource_metadata=/);
    assert.equal(h.apiCalls.length, 0);
  } finally { await h.close(); }
});

test("root connect page: EN default, TR via Accept-Language or ?lang, no external resources", async () => {
  const h = await boot();
  try {
    const en = await fetch(`${h.url}/`);
    const enHtml = await en.text();
    assert.equal(en.status, 200);
    assert.match(en.headers.get("content-type"), /^text\/html/);
    assert.equal(en.headers.get("set-cookie"), null);
    assert.match(enHtml, /<html lang="en">/);
    assert.match(enHtml, /claude mcp add --transport http deployvera https:\/\/mcp\.deployvera\.com\/mcp/);
    assert.match(enHtml, /status\.deployvera\.com/);
    assert.match(enHtml, /docs\/en\/mcp/);
    assert.ok(!/(src|href)="https?:\/\/[^"]*\.(js|css|woff2?)"/.test(enHtml));
    assert.ok(!/<script[^>]+src=/.test(enHtml));
    const trAccept = await (await fetch(`${h.url}/`, { headers: { "accept-language": "tr-TR,tr;q=0.9,en;q=0.8" } })).text();
    assert.match(trAccept, /<html lang="tr">/);
    assert.match(trAccept, /docs\/tr\/mcp/);
    const trQuery = await (await fetch(`${h.url}/?lang=tr`)).text();
    assert.match(trQuery, /<html lang="tr">/);
    const enForced = await (await fetch(`${h.url}/?lang=en`, { headers: { "accept-language": "tr" } })).text();
    assert.match(enForced, /<html lang="en">/);
    const mcp = await fetch(`${h.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(mcp.status, 401);
    assert.equal(h.apiCalls.length, 0);
  } finally { await h.close(); }
});

test("body over 1 MB -> 413", async () => {
  const h = await boot();
  try {
    const r = await fetch(`${h.url}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${T1}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ pad: "x".repeat(1024 * 1024 + 10) }) });
    assert.equal(r.status, 413);
  } finally { await h.close(); }
});

test("logs carry only the 12-char token prefix", async () => {
  const h = await boot();
  try {
    const client = await mcpClient(h.url, T1);
    await client.callTool({ name: "list_projects", arguments: {} });
    await client.close();
    await fetch(`${h.url}/healthz`);
    const all = h.logs.join("\n");
    assert.match(all, /POST \/mcp 200 \d+ms token=dvp_AAAAAAAA/);
    assert.ok(!all.includes(T1));
    assert.ok(!all.includes(T1.slice(0, 20)));
    assert.ok(!/authorization|bearer/i.test(all));
  } finally { await h.close(); }
});

test("HTTP config: no token needed, https-only API, PORT validation", () => {
  assert.deepEqual(loadHttpConfig({}), { baseUrl: "https://api.deployvera.com/api", port: 3000, host: "0.0.0.0", resource: "https://mcp.deployvera.com/mcp", authServer: "https://api.deployvera.com" });
  assert.throws(() => loadHttpConfig({ DEPLOYVERA_API_URL: "http://evil.example/api" }));
  assert.throws(() => loadHttpConfig({ DEPLOYVERA_MCP_RESOURCE: "http://mcp.example/mcp" }));
  assert.throws(() => loadHttpConfig({ DEPLOYVERA_AUTH_SERVER: "http://api.example" }));
  assert.doesNotThrow(() => loadHttpConfig({
    DEPLOYVERA_API_URL: "http://127.0.0.1:8000/api",
    DEPLOYVERA_MCP_RESOURCE: "http://localhost:3000/mcp",
    DEPLOYVERA_AUTH_SERVER: "http://127.0.0.1:8000",
  }));
  const lanUrls = {
    DEPLOYVERA_API_URL: "http://api.workspace.192.168.10.47.sslip.io/api",
    DEPLOYVERA_MCP_RESOURCE: "http://mcp.workspace.192.168.10.47.sslip.io/mcp",
    DEPLOYVERA_AUTH_SERVER: "http://api.workspace.192.168.10.47.sslip.io",
  };
  assert.deepEqual(loadHttpConfig({ ...lanUrls, DEPLOYVERA_ALLOW_HTTP: "true" }), {
    baseUrl: lanUrls.DEPLOYVERA_API_URL, port: 3000, host: "0.0.0.0",
    resource: lanUrls.DEPLOYVERA_MCP_RESOURCE, authServer: lanUrls.DEPLOYVERA_AUTH_SERVER,
  });
  assert.deepEqual(loadHttpConfig({ ...lanUrls, INTERNAL_MODE: "true" }), {
    baseUrl: lanUrls.DEPLOYVERA_API_URL, port: 3000, host: "0.0.0.0",
    resource: lanUrls.DEPLOYVERA_MCP_RESOURCE, authServer: lanUrls.DEPLOYVERA_AUTH_SERVER,
  });
  assert.throws(() => loadHttpConfig({ PORT: "abc" }));
});

test("--http starts without DEPLOYVERA_TOKEN and exits cleanly on SIGTERM", async () => {
  const { spawn } = await import("node:child_process");
  const bin = new URL("../bin/deployvera-mcp.js", import.meta.url).pathname;
  const child = spawn(process.execPath, [bin, "--http"], { env: { PATH: process.env.PATH, PORT: "0" } });
  await new Promise((resolve, reject) => { child.stdout.on("data", (d) => /listening/.test(String(d)) && resolve()); child.on("exit", () => reject(new Error("exited early"))); });
  // The "listening" line is printed just before the SIGTERM handlers are registered; give the child a moment so the
  // signal never lands in that window (it would end the process by signal, exit code null, instead of 0).
  await new Promise((resolve) => setTimeout(resolve, 150));
  const code = await new Promise((resolve) => { child.on("exit", resolve); child.kill("SIGTERM"); });
  assert.equal(code, 0);
});

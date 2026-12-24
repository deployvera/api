import test from "node:test";
import assert from "node:assert/strict";
import { connect, res } from "./helpers.mjs";
import { startHttp, shutdown } from "../src/http.js";
import { brandText } from "../src/brand.js";
import { BASE } from "./helpers.mjs";

const ENV = { INTERNAL_MODE: "true", INTERNAL_BRAND_NAME: "Örnek Workspace", MCP_PUBLIC_URL: "http://mcp.workspace.192.168.10.47.sslip.io/mcp" };
const LEAK = /deploy\s?vera|veyra|\bvera\b/i;

test("Internal mode: server identity, instructions and tool list carry no DeployVera/Vera/Veyra", async () => {
  const { client } = await connect(() => res(200, {}), { env: ENV });
  const info = client.getServerVersion();
  assert.equal(info.name, "internal-workspace");
  assert.equal(info.title, "Örnek Workspace");
  assert.doesNotMatch(JSON.stringify(info), LEAK);
  const instructions = client.getInstructions();
  assert.match(instructions, /Örnek Workspace/);
  assert.match(instructions, /http:\/\/workspace\.192\.168\.10\.47\.sslip\.io\/clientarea/);
  assert.doesNotMatch(instructions, /deployvera/i);
  assert.doesNotMatch(instructions, /report_to_/);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 21, "feedback tool is not offered on-prem");
  assert.ok(!tools.some((t) => t.name === "report_to_deployvera"));
  assert.doesNotMatch(JSON.stringify(tools), LEAK);
});

test("Internal mode: error and approval messages are branded", async () => {
  const { call } = await connect((c) => (c.path === "/deployments" ? res(402, { code: "PAYMENT_REQUIRED" }) : res(500, {})), { env: ENV });
  const r = await call("list_projects");
  assert.equal(r.isError, true);
  assert.doesNotMatch(r.text, LEAK);
  const s = await call("list_services");
  assert.doesNotMatch(s.text, /deployvera/i);
});

test("hosted mode keeps the DeployVera identity", async () => {
  const { client } = await connect(() => res(200, {}));
  assert.equal(client.getServerVersion().name, "deployvera");
  assert.match(client.getInstructions(), /report_to_deployvera/);
  assert.equal((await client.listTools()).tools.length, 22);
  assert.equal(brandText("DeployVera panel", {}), "DeployVera panel");
});

test("brandText leaves ordinary words and repo paths alone", () => {
  assert.equal(brandText("several coverage average", ENV), "several coverage average");
  assert.equal(brandText("Open the DeployVera panel: https://deployvera.com/clientarea", ENV), "Open the Örnek Workspace panel: http://workspace.192.168.10.47.sslip.io/clientarea");
  assert.equal(brandText("https://github.com/acme/deployvera-tools", ENV), "https://github.com/acme/deployvera-tools");
});

test("Internal mode HTTP: landing, 401 and protected-resource metadata are branded; icons are not served", async () => {
  const server = await startHttp({ port: 0, host: "127.0.0.1", baseUrl: BASE, fetch: async () => res(200, {}), log() {}, resource: "http://mcp.workspace.192.168.10.47.sslip.io/mcp", authServer: "http://api.workspace.192.168.10.47.sslip.io", env: ENV });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(`${url}/`)).text();
    assert.match(page, /Örnek Workspace MCP/);
    assert.doesNotMatch(page, LEAK);
    const unauth = await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(unauth.status, 401);
    assert.doesNotMatch(JSON.stringify(await unauth.json()), LEAK);
    const prm = await (await fetch(`${url}/.well-known/oauth-protected-resource`)).text();
    assert.doesNotMatch(prm, LEAK);
    assert.equal((await fetch(`${url}/icon.svg`)).status, 404);
  } finally { await shutdown(server); }
});

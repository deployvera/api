import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TOKEN } from "./helpers.mjs";

const bin = new URL("../bin/deployvera-mcp.js", import.meta.url).pathname;

test("stdio smoke: initialize + tools/list exposes the 22 tools", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin], env: { PATH: process.env.PATH, DEPLOYVERA_TOKEN: TOKEN, DEPLOYVERA_API_URL: "http://127.0.0.1:9/api" } });
  const client = new Client({ name: "smoke", version: "0" });
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["cancel_build", "check_approval", "check_domain", "create_project", "delete_env_var", "deploy", "explain_build_failure", "get_build", "get_build_logs", "get_database_logs", "get_project", "list_databases", "list_env_vars", "list_projects", "list_repositories", "list_services", "remove_domain", "report_to_deployvera", "rollback", "set_domain", "set_env_vars", "start_domain_verification"]);
    const r = await client.callTool({ name: "list_projects", arguments: {} });
    assert.ok(r.isError);
    assert.ok(!JSON.stringify(r).includes(TOKEN));
  } finally {
    await client.close();
  }
});

test("missing token fails at startup with a clear stderr message", () => {
  const r = spawnSync(process.execPath, [bin], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /DEPLOYVERA_TOKEN is not set/);
});

test("--version and --help", () => {
  const v = spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8" });
  assert.equal(v.stdout.trim(), "0.7.0");
  const h = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  assert.match(h.stdout, /DEPLOYVERA_TOKEN/);
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "../src/client.js";
import { createServer } from "../src/server.js";

// The suite must give the same results whatever the ambient environment is: pin
// the hosted (DeployVera) identity here. Internal tests pass their own `env`.
process.env.INTERNAL_MODE = "false";
for (const key of ["INTERNAL_BRAND_NAME", "INTERNAL_PANEL_URL", "MCP_PUBLIC_URL", "DEPLOYVERA_ALLOW_HTTP"]) delete process.env[key];

export const TOKEN = "dvp_TESTTOKEN0123456789abcdefghijklmnopqrstuv";
export const BASE = "https://api.example.test/api";

export function res(status, body, headers = {}) {
  return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** routes: (method, pathWithQuery, init) => Response | undefined. Records calls. */
export async function connect(routes, { env } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname.replace("/api", ""), query: u.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const r = await routes(call);
    if (!r) throw new Error(`unrouted ${call.method} ${call.path}`);
    return r;
  };
  const sleeps = [];
  const server = createServer({ client: createClient({ baseUrl: BASE, token: TOKEN, fetch }), sleep: async (ms) => { sleeps.push(ms); }, ...(env ? { env } : {}) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: r.content.map((c) => c.text).join("\n") };
  };
  return { client, call, calls, sleeps };
}

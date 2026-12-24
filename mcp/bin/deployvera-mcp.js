#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, ConfigError, VERSION } from "../src/config.js";
import { createClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { loadHttpConfig, startHttp, shutdown } from "../src/http.js";

const HELP = `deployvera-mcp ${VERSION}
MCP server (stdio) for deploying existing DeployVera projects from coding agents.

Usage: deployvera-mcp [--http] [--help] [--version]

Modes:
  (default)  stdio, one token from DEPLOYVERA_TOKEN.
  --http     Streamable HTTP (stateless), also DEPLOYVERA_MCP_MODE=http.
             POST /mcp with "Authorization: Bearer dvp_..." or an OAuth dvo_ token per request;
             listens on PORT (default 3000). DEPLOYVERA_TOKEN is not used.

Environment:
  DEPLOYVERA_MCP_RESOURCE / DEPLOYVERA_AUTH_SERVER (http) OAuth metadata: resource URL
                       (default https://mcp.deployvera.com/mcp) and authorization server
                       (default https://api.deployvera.com).
  DEPLOYVERA_TOKEN     Personal access token (dvp_...), required.
                       Create one in DeployVera panel > Settings > API tokens.
  DEPLOYVERA_API_URL   API base URL (default https://api.deployvera.com/api).
                       https only; http allowed for localhost / 127.0.0.1.
                       Set DEPLOYVERA_ALLOW_HTTP=true or INTERNAL_MODE=true to allow other http URLs.
`;

const arg = process.argv[2];
const httpMode = process.argv.includes("--http") || process.env.DEPLOYVERA_MCP_MODE === "http";
if (arg === "--version" || arg === "-v") {
  console.log(VERSION);
} else if (arg === "--help" || arg === "-h") {
  console.log(HELP);
} else if (httpMode) {
  try {
    const { port, host, baseUrl, resource, authServer } = loadHttpConfig();
    const server = await startHttp({ port, host, baseUrl, resource, authServer });
    console.log(`deployvera-mcp ${VERSION} http listening on ${host}:${server.address().port} (api ${new URL(baseUrl).origin})`);
    const stop = () => shutdown(server).then(() => process.exit(0));
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    console.error(error instanceof ConfigError ? `deployvera-mcp: ${error.message}` : `deployvera-mcp: failed to start: ${error?.message}`);
    process.exit(1);
  }
} else {
  try {
    const { token, baseUrl } = loadConfig();
    const server = createServer({ client: createClient({ baseUrl, token }) });
    await server.connect(new StdioServerTransport());
    console.error(`deployvera-mcp ${VERSION} ready (${new URL(baseUrl).origin})`);
  } catch (error) {
    console.error(error instanceof ConfigError ? `deployvera-mcp: ${error.message}` : `deployvera-mcp: failed to start: ${error?.message}`);
    process.exit(1);
  }
}

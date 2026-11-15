import { createServer as createHttpServer } from "node:http";
import { createClient } from "./client.js";
import { createServer } from "./server.js";

export const MAX_BODY_BYTES = 1024 * 1024;
// get_build can hold a request for up to 120 s.
export const REQUEST_TIMEOUT_MS = 150_000;


const AUTH_HELP =

/** HTTP-mode settings. The token is per request, so none is required here. */
export function loadHttpConfig(env = process.env) {
  const raw = env.PORT === undefined || env.PORT === "" ? "3000" : String(env.PORT);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT must be an integer between 0 and 65535.");
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "Cache-Control": "no-store", ...headers });
  res.end(payload);
}

function rpcError(res, status, code, message, headers) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

class BodyTooLarge extends Error {}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return reject(new BodyTooLarge());
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        reject(new BodyTooLarge());
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Stateless Streamable HTTP server: every POST /mcp gets a fresh MCP server and
 * API client bound to the caller's bearer token. Nothing is stored between requests.
 */
  async function handleMcp(req, res, tokenInfo) {
    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return rpcError(res, 413, -32600, "Request body too large (max 1 MB).", { Connection: "close" });
      }
      throw error;
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return rpcError(res, 400, -32700, "Parse error: body must be JSON.");
    }
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
  }

  const handler = async (req, res) => {
    const started = process.hrtime.bigint();
    const method = req.method || "GET";
    const path = (req.url || "/").split("?")[0];
    const header = String(req.headers.authorization || "");
    const match = TOKEN_RE.exec(header);
    const prefix = match ? match[1].slice(0, 12) : "-";
    let logged = false;
    const finish = () => {
      if (logged) return;
      logged = true;
      const ms = Number((process.hrtime.bigint() - started) / 1_000_000n);
      log(`${method} ${path} ${res.statusCode} ${ms}ms token=${prefix}`);
    };
    res.on("finish", finish);
    res.on("close", finish);

    try {
      if (path === "/healthz" && method === "GET") return sendJson(res, 200, { status: "ok", version: VERSION });
      if (path === "/" && method === "GET") {
      }
      if (path === "/mcp") {
        if (method !== "POST") return rpcError(res, 405, -32000, "Method not allowed. This server is stateless: use POST /mcp.", { Allow: "POST" });
        return await handleMcp(req, res, { token: match[1] });
      }
      sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error.");
      else res.end();
    }
  };

  const server = createHttpServer(handler);
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  return server;
}

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

export function shutdown(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
    setTimeout(() => { server.closeAllConnections?.(); resolve(); }, 10_000).unref();
  });
}

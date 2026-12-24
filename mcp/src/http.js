import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { VERSION, ConfigError, DEFAULT_API_URL, DEFAULT_RESOURCE_URL, DEFAULT_AUTH_SERVER, SCOPES_SUPPORTED, CHALLENGE_SCOPE, allowsHttp, parseApiUrl } from "./config.js";
import { createClient } from "./client.js";
import { createServer } from "./server.js";
import { renderRootHtml, pickLanguage } from "./landing.js";
import { internalMode, brandName, brandText } from "./brand.js";

export const MAX_BODY_BYTES = 1024 * 1024;
// get_build can hold a request for up to 120 s.
export const REQUEST_TIMEOUT_MS = 150_000;

const TOKEN_RE = /^Bearer (dv[po]_[A-Za-z0-9_.~-]{8,256})$/;

// Brand icons served from mcp/public (static, public, no auth). Read once at startup.
const ICON_CACHE_CONTROL = "public, max-age=86400";
const STATIC_ASSETS = new Map(
  [
    ["/favicon.ico", "favicon.ico", "image/x-icon"],
    ["/favicon.png", "deployvera-app-icon.png", "image/png"],
    ["/apple-touch-icon.png", "deployvera-app-icon.png", "image/png"],
    ["/icon.svg", "deployvera-profile.svg", "image/svg+xml"],
  ].map(([route, file, type]) => [route, { body: readFileSync(new URL(`../public/${file}`, import.meta.url)), type }]),
);

// Bağlantı sayfası: dil başına bir kez üretilir (statik).
const ROOT_PAGES = { en: renderRootHtml("en"), tr: renderRootHtml("tr") };
const ROOT_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  Vary: "Accept-Language",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const AUTH_HELP =
  "A DeployVera access token is required. OAuth-capable clients sign in through the browser automatically; otherwise create a personal access token in the " +
  "DeployVera panel (Ayarlar > Yapay zekâ ajanı erişimi) and send it as 'Authorization: Bearer dvp_...'.";

const AUTH_FAILURE_CODES = new Set(["PAT_INVALID", "PAT_DISABLED"]);

function absoluteUrl(raw, name, allowHttp) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== "https:" && !(u.protocol === "http:" && (allowHttp || u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new Error("scheme");
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    throw new ConfigError(`${name} must be an https URL.`);
  }
}

/** HTTP-mode settings. The token is per request, so none is required here. */
export function loadHttpConfig(env = process.env) {
  const allowHttp = allowsHttp(env);
  const baseUrl = parseApiUrl(env.DEPLOYVERA_API_URL || DEFAULT_API_URL, env);
  const raw = env.PORT === undefined || env.PORT === "" ? "3000" : String(env.PORT);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT must be an integer between 0 and 65535.");
  const resource = absoluteUrl(env.DEPLOYVERA_MCP_RESOURCE || DEFAULT_RESOURCE_URL, "DEPLOYVERA_MCP_RESOURCE", allowHttp);
  const authServer = absoluteUrl(env.DEPLOYVERA_AUTH_SERVER || DEFAULT_AUTH_SERVER, "DEPLOYVERA_AUTH_SERVER", allowHttp);
  return { baseUrl, port, host: "0.0.0.0", resource, authServer };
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
function renderInternalRoot(env, resource) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const name = esc(brandName(env));
  return `<!DOCTYPE html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name} MCP</title>` +
    `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}code{background:#eee;padding:.1rem .35rem;border-radius:4px}</style></head><body>` +
    `<h1>${name} MCP</h1><p>MCP: <code>${esc(resource)}</code></p>` +
    `<p>Bu uç noktaya OAuth destekleyen bir istemci ile veya panelden oluşturulan kişisel erişim anahtarı (<code>Authorization: Bearer dvp_...</code>) ile bağlanılır.</p></body></html>\n`;
}

export function createHttpApp({ baseUrl, fetch, sleep, log = (line) => console.log(line), resource = DEFAULT_RESOURCE_URL, authServer = DEFAULT_AUTH_SERVER, env = process.env }) {
  const internal = internalMode(env);
  const rootPages = internal ? { en: renderInternalRoot(env, resource), tr: renderInternalRoot(env, resource) } : ROOT_PAGES;
  const staticAssets = internal ? new Map() : STATIC_ASSETS;
  const prmUrl = `${new URL(resource).origin}/.well-known/oauth-protected-resource`;
  const challenge = `Bearer resource_metadata="${prmUrl}", scope="${CHALLENGE_SCOPE}"`;
  const prm = {
    resource,
    authorization_servers: [authServer],
    scopes_supported: SCOPES_SUPPORTED,
    bearer_methods_supported: ["header"],
    ...(internal ? {} : { resource_documentation: "https://github.com/deployvera/deployvera-mcp" }),
  };
  const fetchImpl = fetch || globalThis.fetch;

  function unauthorized(res, message = AUTH_HELP) {
    return sendJson(res, 401, { error: "unauthorized", message: brandText(message, env) }, { "WWW-Authenticate": challenge });
  }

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
    // Watch API answers: a rejected token must surface as HTTP 401 so OAuth clients re-authenticate.
    let authFailed = false;
    const watchedFetch = async (url, init) => {
      const r = await fetchImpl(url, init);
      if (r.status === 401 || r.status === 403) {
        const code = await r.clone().json().then((b) => b?.code).catch(() => null);
        if (AUTH_FAILURE_CODES.has(code) || (r.status === 401 && !code)) authFailed = true;
      }
      return r;
    };
    const client = createClient({ baseUrl, token: tokenInfo.token, fetch: watchedFetch });
    const server = createServer({ client, sleep, env });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    const webRequest = new Request(`http://${req.headers.host || "localhost"}${req.url}`, { method: "POST", headers, body: raw });
    const webResponse = await transport.handleRequest(webRequest, { parsedBody: body });
    if (authFailed) return unauthorized(res, "The DeployVera token is invalid, expired, revoked or disabled. Sign in again or create a new token.");
    const out = {};
    webResponse.headers.forEach((v, k) => { out[k] = v; });
    res.writeHead(webResponse.status, out);
    res.end(Buffer.from(await webResponse.arrayBuffer()));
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
      const asset = method === "GET" ? staticAssets.get(path) : undefined;
      if (asset) {
        res.writeHead(200, { "Content-Type": asset.type, "Content-Length": asset.body.length, "Cache-Control": ICON_CACHE_CONTROL });
        return res.end(asset.body);
      }
      if (path === "/healthz" && method === "GET") return sendJson(res, 200, { status: "ok", version: VERSION });
      if (path === "/" && method === "GET") {
        const page = rootPages[pickLanguage(req.url, req.headers["accept-language"])];
        res.writeHead(200, { ...ROOT_HEADERS, "Content-Length": Buffer.byteLength(page) });
        return res.end(page);
      }
      if ((path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") && method === "GET") {
        return sendJson(res, 200, prm, { "Cache-Control": "public, max-age=300" });
      }
      if (path === "/mcp") {
        if (method !== "POST") return rpcError(res, 405, -32000, "Method not allowed. This server is stateless: use POST /mcp.", { Allow: "POST" });
        if (!match) return unauthorized(res);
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

export function startHttp({ port, host, baseUrl, fetch, sleep, log, resource, authServer, env }) {
  const server = createHttpApp({ baseUrl, fetch, sleep, log, resource, authServer, ...(env ? { env } : {}) });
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

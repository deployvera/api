import { readFileSync } from "node:fs";

export const DEFAULT_API_URL = "https://api.deployvera.com/api";
export const DEFAULT_RESOURCE_URL = "https://mcp.deployvera.com/mcp";
export const DEFAULT_AUTH_SERVER = "https://api.deployvera.com";
export const SCOPES_SUPPORTED = ["read", "deploy", "env", "support"];
export const CHALLENGE_SCOPE = "read deploy env support";

export const VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export class ConfigError extends Error {}

  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new ConfigError("DEPLOYVERA_API_URL is not a valid URL.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    throw new ConfigError(
    );
  }
  if (url.username || url.password) {
    throw new ConfigError("DEPLOYVERA_API_URL must not contain credentials.");
  }
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/+$/, "");
}

/** Reads and validates the environment. Never echoes the token. */
export function loadConfig(env = process.env) {
  const token = String(env.DEPLOYVERA_TOKEN || "").trim();
  if (!token) {
    throw new ConfigError(
      "DEPLOYVERA_TOKEN is not set. Create a personal access token in the DeployVera panel " +
        "(Settings > AI agent access) and pass it as the DEPLOYVERA_TOKEN environment variable.",
    );
  }
  if (!/^dv[po]_/.test(token)) {
    throw new ConfigError(
      "DEPLOYVERA_TOKEN does not look like a DeployVera token (expected the dvp_ or dvo_ prefix).",
    );
  }
  return { token, baseUrl };
}

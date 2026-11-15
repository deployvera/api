import { readFileSync } from "node:fs";

export const DEFAULT_API_URL = "https://api.deployvera.com/api";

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
    );
  }
    throw new ConfigError(
    );
  }
  return { token, baseUrl };
}

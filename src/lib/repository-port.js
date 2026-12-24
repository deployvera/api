// Pure port / env-name discovery for repository detection. No network, no file system.
//
// SECURITY: env files (especially a real `.env`) hold secrets. `parseDotenv` parses in memory and only ever
// returns variable NAMES (strict identifier regex) and VALIDATED port numbers; no raw value leaves this module.

export const MAX_ENV_FILE_BYTES = 32 * 1024;
export const MAX_ENV_FILE_ENCODED = Math.ceil(MAX_ENV_FILE_BYTES / 3) * 4;
// Read at most two of these, in this priority order (a real `.env` last: it is treated as sensitive).
export const ENV_FILE_PRIORITY = [".env.example", ".env.sample", ".env.template", ".env.production", ".env"];
export const MAX_ENV_FILES = 2;
export const MAX_ENV_NAMES = 60;
const MAX_ENV_NAME_LENGTH = 64;
const MAX_QUOTED_CONTINUATION_LINES = 100;
const MAX_SCRIPT_LENGTH = 500;
const MAX_REQUIREMENTS_BYTES = 32 * 1024;

export const ENV_PORT_KEYS = ["PORT", "APP_PORT", "SERVER_PORT", "HTTP_PORT", "API_PORT", "WEB_PORT", "LISTEN_PORT"];
// Well-known system ports that are never a web app's listen port.
const RESERVED_PORTS = new Set([22, 25]);
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const QUOTES = new Set(['"', "'", "`"]);

const NODE_FRAMEWORKS_3000 = ["next", "nuxt", "express", "fastify", "koa", "hono", "@nestjs/core", "@remix-run/serve", "@sveltejs/kit"];
// Priority order matters when several are listed (first match wins).
const PYTHON_FRAMEWORK_PORTS = [["django", 8000], ["fastapi", 8000], ["uvicorn", 8000], ["flask", 5000]];

/** Integer 1..65535 from a plain decimal string; null for anything else (interpolation, text, 0, reserved). */
export function validPort(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65_535 && !RESERVED_PORTS.has(port) ? port : null;
}

/** Value of a `KEY=value` remainder; multi-line quoted values report how many extra lines they swallowed. */
function readValue(rest, lines, index) {
  const text = rest.trimStart();
  const quote = text[0];
  if (!QUOTES.has(quote)) return { value: text.replace(/(^|\s)#.*$/, "").trim(), consumed: 0 };
  const close = (line, from) => {
    for (let at = from; at < line.length; at += 1) {
      if (quote === '"' && line[at] === "\\") { at += 1; continue; }
      if (line[at] === quote) return at;
    }
    return -1;
  };
  const sameLine = close(text, 1);
  if (sameLine !== -1) return { value: text.slice(1, sameLine), consumed: 0 };
  // Quoted value spanning lines (PEM keys etc.): skip its body so it is not mistaken for variables.
  for (let offset = 1; offset <= MAX_QUOTED_CONTINUATION_LINES && index + offset < lines.length; offset += 1) {
    if (close(lines[index + offset], 0) !== -1) return { value: null, consumed: offset };
  }
  return { value: null, consumed: 0 };
}

/**
 * Parse dotenv text. Returns `{ names, ports }`: variable names (identifier-only, <=64 chars, <=60, deduplicated,
 * in file order) and the validated numeric value of each port key present. Values are never returned.
 */
export function parseDotenv(text) {
  const result = { names: [], ports: {} };
  if (typeof text !== "string" || !text || text.includes("\0") || Buffer.byteLength(text) > MAX_ENV_FILE_BYTES) return result;
  const lines = text.replace(/^﻿/, "").split(/\r\n|\n|\r/);
  const seen = new Set();
  const portValues = new Map();
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(#|$)/.test(lines[index])) continue;
    const match = /^\s*(?:export\s+)?([^\s=]+)\s*=(.*)$/.exec(lines[index]);
    if (!match) continue;
    const [, name, rest] = match;
    const { value, consumed } = readValue(rest, lines, index);
    index += consumed;
    if (!NAME_PATTERN.test(name) || name.length > MAX_ENV_NAME_LENGTH) continue;
    if (!seen.has(name) && result.names.length < MAX_ENV_NAMES) { seen.add(name); result.names.push(name); }
    if (ENV_PORT_KEYS.includes(name)) portValues.set(name, value); // dotenv: the last duplicate wins
  }
  for (const key of ENV_PORT_KEYS) {
    const port = validPort(portValues.get(key));
    if (port !== null) result.ports[key] = port;
  }
  return result;
}

/** First valid port across the parsed env files in file order, then key priority. */
export function portFromEnvFiles(files) {
  for (const file of Array.isArray(files) ? files : []) {
    const parsed = file && typeof file.text === "string" ? parseDotenv(file.text) : null;
    const key = parsed && ENV_PORT_KEYS.find((candidate) => candidate in parsed.ports);
    if (key) return { port: parsed.ports[key], file: String(file.name) };
  }
  return null;
}

/** Variable names of the first env file that defines any: `{ envFile, envNames }`. */
export function envNamesFromFiles(files) {
  for (const file of Array.isArray(files) ? files : []) {
    const parsed = file && typeof file.text === "string" ? parseDotenv(file.text) : null;
    if (parsed?.names.length) return { envFile: String(file.name), envNames: parsed.names };
  }
  return { envFile: null, envNames: [] };
}

/** Port from `--port N`, `--port=N`, `-p N`, `-p=N` or `PORT=N` in scripts.start / scripts.serve. */
export function portFromPackageScripts(manifest) {
  const scripts = manifest && typeof manifest === "object" && manifest.scripts && typeof manifest.scripts === "object" ? manifest.scripts : null;
  if (!scripts) return null;
  for (const name of ["start", "serve"]) {
    const script = scripts[name];
    if (typeof script !== "string") continue;
    const text = script.slice(0, MAX_SCRIPT_LENGTH);
    const match = /(?:^|[\s;&|(])(?:--port(?:=|\s+)|-p(?:=|\s+)|PORT=)["']?(\d{1,5})(?![\w.])/.exec(text);
    const port = match ? validPort(match[1]) : null;
    if (port !== null) return port;
  }
  return null;
}

const dependencyKeys = (value) => (value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : []);

/** Low-confidence framework default; null when unsure. Python/PHP guesses need no Dockerfile (their file is not read otherwise). */
export function frameworkPort({ manifest, composer, requirementsText, dockerfile }) {
  const names = new Set([...dependencyKeys(manifest?.dependencies), ...dependencyKeys(manifest?.devDependencies)]);
  if (NODE_FRAMEWORKS_3000.some((name) => names.has(name))) return 3000;
  if (dockerfile) return null;
  if (dependencyKeys(composer?.require).includes("laravel/framework")) return 8000;
  if (typeof requirementsText === "string" && Buffer.byteLength(requirementsText) <= MAX_REQUIREMENTS_BYTES) {
    const packages = new Set(requirementsText.split(/\r?\n/)
      .map((line) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line)?.[1]?.toLowerCase())
      .filter(Boolean));
    const found = PYTHON_FRAMEWORK_PORTS.find(([name]) => packages.has(name));
    if (found) return found[1];
  }
  return null;
}

/** Port hint with provenance. Priority: Dockerfile EXPOSE > env file > package.json scripts > framework default. */
export function resolvePort({ dockerfilePort, envFiles, manifest, composer, requirementsText, dockerfile, staticSite }) {
  const empty = { portHint: null, portSource: null, portFile: null };
  if (staticSite) return empty;
  if (dockerfilePort) return { portHint: dockerfilePort, portSource: "dockerfile", portFile: null };
  const env = portFromEnvFiles(envFiles);
  if (env) return { portHint: env.port, portSource: "env", portFile: env.file };
  const script = portFromPackageScripts(manifest);
  if (script !== null) return { portHint: script, portSource: "package", portFile: null };
  const framework = frameworkPort({ manifest, composer, requirementsText, dockerfile });
  return framework === null ? empty : { portHint: framework, portSource: "framework", portFile: null };
}

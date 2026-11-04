import { validateDatabaseProtocol } from "./environment-scope.js";
export function validateInitialEnv(entries) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries) || entries.length > 200) throw new Error("ENV_TOO_MANY");
  const seen = new Set();
  let bytes = 0;
  return entries.map((entry) => {
    const key = entry?.key;
    const value = entry?.value;
    if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > 256 || seen.has(key)) throw new Error("ENV_KEY_INVALID");
    if (typeof value !== "string" || value.includes("\0")) throw new Error("ENV_VALUE_INVALID");
    // Runtime/version controls are owned by the deployment settings, not the dotenv input.
    if (/^(?:COOLIFY_|NIXPACKS_|DEPLOYVERA_)/i.test(key)) throw new Error("ENV_KEY_RESERVED");
    bytes += Buffer.byteLength(key + value);
    if (bytes > 65536) throw new Error("ENV_TOO_MANY");
    if (entry.buildTime !== undefined && typeof entry.buildTime !== "boolean") throw new Error("ENV_SCOPE_INVALID");
    validateDatabaseProtocol(key,value);
    seen.add(key);
    return { key, value, ...(entry.buildTime !== undefined ? {buildTime:entry.buildTime} : {}) };
  });
}

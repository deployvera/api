// Örnek Workspace (on-prem) mode: no visible text may carry the DeployVera / Vera / Veyra brand.
// The hosted service is unchanged; only INTERNAL_MODE=true switches the wording.

export const DEFAULT_INTERNAL_BRAND = "Örnek Workspace";

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());

export const internalMode = (env = process.env) => truthy(env.INTERNAL_MODE);

export const brandName = (env = process.env) => (internalMode(env) ? String(env.INTERNAL_BRAND_NAME || "").trim() || DEFAULT_INTERNAL_BRAND : "DeployVera");

/** Panel origin: INTERNAL_PANEL_URL, else MCP_PUBLIC_URL without its "mcp." host label. */
export function panelOrigin(env = process.env) {
  if (!internalMode(env)) return "https://deployvera.com";
  for (const raw of [env.INTERNAL_PANEL_URL, String(env.MCP_PUBLIC_URL || "").replace("//mcp.", "//")]) {
    try {
      const u = new URL(String(raw));
      if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
    } catch { /* try next */ }
  }
  return "";
}

/** Rewrites DeployVera wording in static text. Identity outside Internal mode. */
export function brandText(text, env = process.env) {
  const s = String(text ?? "");
  if (!internalMode(env)) return s;
  const brand = brandName(env);
  const origin = panelOrigin(env);
  return s
    .replace(/https:\/\/(?:www\.)?deployvera\.com\/clientarea/gi, origin ? `${origin}/clientarea` : "the panel")
    .replace(/https:\/\/[a-z0-9.-]*deployvera\.com\S*/gi, "")
    .replace(/(?<![\w/.-])(?:DeployVera|Veyra|Vera)(?![\w.-])/gi, brand)
    .replace(/[ \t]{2,}/g, " ");
}

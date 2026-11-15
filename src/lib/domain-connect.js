import crypto from "node:crypto";

// Domain Connect eşzamanlı (synchronous) akış URL üreticisi. Saf: DB/ağ yok.
// Şablonlar: docs/domain-connect/*.json. Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part D.

export const DOMAIN_CONNECT_PROVIDER_ID = "deployvera.com";
export const DOMAIN_CONNECT_KEY_HOST = "_dck1";

export const normalizePrivateKey = (value) => String(value ?? "").replace(/\\n/g, "\n").trim();

/**
 * Spec: imza, `sig` ve `key` hariç tüm sorgu dizesi üzerindedir (değerler URL-kodlu);
 * RSA-SHA256, base64. `key` genel anahtarın TXT ana makine adıdır (`_dck1`).
 */
export function buildDomainConnectUrl({
  urlSyncUX, serviceId, domain, host = "", variables = {}, groupIds = [], redirectUri, state, privateKey,
}) {
  const params = [["domain", domain]];
  if (host) params.push(["host", host]);
  for (const [name, value] of Object.entries(variables)) params.push([name, String(value)]);
  if (groupIds.length) params.push(["groupId", groupIds.join(",")]);
  if (redirectUri) params.push(["redirect_uri", redirectUri]);
  if (state) params.push(["state", state]);
  const query = params.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
  const signature = crypto.createSign("RSA-SHA256").update(query).sign(normalizePrivateKey(privateKey), "base64");
  const base = `${String(urlSyncUX).replace(/\/+$/, "")}/v2/domainTemplates/providers/${DOMAIN_CONNECT_PROVIDER_ID}/services/${serviceId}/apply`;
  return `${base}?${query}&sig=${encodeURIComponent(signature)}&key=${DOMAIN_CONNECT_KEY_HOST}`;
}

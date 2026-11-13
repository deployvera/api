import dns from "node:dns/promises";
import net from "node:net";
import { isLikelyApex, normalizeCustomDomain } from "./custom-domains.js";

// DNS sağlayıcı tespiti. Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part D.
// Saf + enjekte edilebilir çözümleyici/fetch: testte ağ kullanılmaz.

export class DnsProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DnsProviderError";
    this.code = code;
  }
}

export const DNS_METHODS = Object.freeze(["REGISTRAR_OWNED", "CLOUDFLARE_TOKEN", "DOMAIN_CONNECT", "MANUAL"]);

/**
 * Ad sunucusu desenleri (küçük harf, `includes`). `dashboardUrl` içindeki {domain}
 * bölge adıyla doldurulur; kararlı derin bağlantısı olmayan sağlayıcılarda DNS/alan
 * adı sayfasının kararlı adresi kullanılır (tahmin edilen derin bağlantı verilmez).
 */
export const DNS_PROVIDERS = Object.freeze([
  { id: "cloudflare", name: "Cloudflare", patterns: ["ns.cloudflare.com"], dashboardUrl: "https://dash.cloudflare.com/?to=/:account/{domain}/dns", method: "CLOUDFLARE_TOKEN", guideKey: "cloudflare" },
  { id: "godaddy", name: "GoDaddy", patterns: ["domaincontrol.com"], dashboardUrl: "https://dcc.godaddy.com/control/portfolio", method: "MANUAL", guideKey: "godaddy" },
  { id: "namecheap", name: "Namecheap", patterns: ["registrar-servers.com"], dashboardUrl: "https://ap.www.namecheap.com/Domains/DomainControlPanel/{domain}/advancedns", method: "MANUAL", guideKey: "namecheap" },
  { id: "ionos", name: "IONOS", patterns: ["ui-dns."], dashboardUrl: "https://my.ionos.com/domains", method: "MANUAL", guideKey: "ionos" },
  { id: "route53", name: "AWS Route 53", patterns: ["awsdns-"], dashboardUrl: "https://console.aws.amazon.com/route53/v2/hostedzones", method: "MANUAL", guideKey: "route53" },
  { id: "google-cloud-dns", name: "Google Cloud DNS", patterns: ["googledomains.com", "ns-cloud-"], dashboardUrl: "https://console.cloud.google.com/net-services/dns/zones", method: "MANUAL", guideKey: "google-cloud-dns" },
  { id: "digitalocean", name: "DigitalOcean", patterns: ["digitalocean.com"], dashboardUrl: "https://cloud.digitalocean.com/networking/domains", method: "MANUAL", guideKey: "digitalocean" },
  { id: "hetzner", name: "Hetzner", patterns: ["hetzner.com", "your-server.de"], dashboardUrl: "https://dns.hetzner.com/", method: "MANUAL", guideKey: "hetzner" },
  { id: "ovh", name: "OVH", patterns: ["ovh.net"], dashboardUrl: "https://manager.eu.ovhcloud.com/", method: "MANUAL", guideKey: "ovh" },
  { id: "hostinger", name: "Hostinger", patterns: ["dns-parking.com", "hostinger"], dashboardUrl: "https://hpanel.hostinger.com/domains", method: "MANUAL", guideKey: "hostinger" },
  { id: "vercel", name: "Vercel", patterns: ["vercel-dns.com"], dashboardUrl: "https://vercel.com/dashboard/domains", method: "MANUAL", guideKey: "vercel" },
  { id: "ns1", name: "NS1 / Netlify", patterns: ["nsone.net"], dashboardUrl: null, method: "MANUAL", guideKey: "generic" },
  { id: "wix", name: "Wix", patterns: ["wixdns.net"], dashboardUrl: "https://manage.wix.com/account/domains", method: "MANUAL", guideKey: "wix" },
  { id: "squarespace", name: "Squarespace", patterns: ["squarespacedns.com"], dashboardUrl: "https://account.squarespace.com/domains", method: "MANUAL", guideKey: "squarespace" },
  { id: "natro", name: "Natro", patterns: ["natrohost.com"], dashboardUrl: "https://www.natro.com/", method: "MANUAL", guideKey: "natro" },
  { id: "turhost", name: "Turhost", patterns: ["turhost.com"], dashboardUrl: "https://www.turhost.com/", method: "MANUAL", guideKey: "turhost" },
  { id: "isimtescil", name: "İsimtescil", patterns: ["isimtescil.net"], dashboardUrl: "https://www.isimtescil.net/", method: "MANUAL", guideKey: "isimtescil" },
  { id: "guzelhosting", name: "Güzel Hosting", patterns: ["guzelhosting.com"], dashboardUrl: "https://www.guzelhosting.com/", method: "MANUAL", guideKey: "guzelhosting" },
  { id: "domainnameapi", name: "Domain Name API", patterns: ["domainnameapi.com"], dashboardUrl: null, method: "MANUAL", guideKey: "domainnameapi" },
]);

const normalizeNs = (value) => String(value ?? "").trim().toLowerCase().replace(/\.$/, "");

/** Ad sunucularından sağlayıcıyı seçer; eşleşme yoksa null. */
export function matchDnsProvider(nameservers) {
  const hosts = (nameservers ?? []).map(normalizeNs).filter(Boolean);
  for (const entry of DNS_PROVIDERS) {
    if (hosts.some((host) => entry.patterns.some((pattern) => host.includes(pattern)))) return entry;
  }
  return null;
}

const NO_ANSWER = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

/** Ana makineden başlayıp NS yanıtı veren ilk (en özgül) bölgeyi bulur; apex'in üstüne çıkmaz. */
export async function findZone(hostname, resolver = dns) {
  let candidate = hostname;
  for (;;) {
    try {
      const values = await resolver.resolveNs(candidate);
      if (Array.isArray(values) && values.length) {
        return { zone: candidate, nameservers: values.map(normalizeNs).sort() };
      }
    } catch (error) {
      if (!NO_ANSWER.has(error?.code)) {
        throw new DnsProviderError("DNS_PROVIDER_LOOKUP_FAILED", "DNS sağlayıcısı sorgulanamadı");
      }
    }
    if (isLikelyApex(candidate)) return { zone: candidate, nameservers: [] };
    candidate = candidate.split(".").slice(1).join(".");
  }
}

/** Kullanıcının ACTIVE kayıtlı alan adlarından biri bölgeyi kapsıyor mu (eşit ya da üst alan)? */
export function ownsRegisteredZone(zone, registeredDomains) {
  return (registeredDomains ?? []).some((registered) => {
    const reg = String(registered).toLowerCase();
    return zone === reg || zone.endsWith(`.${reg}`);
  });
}

// --------------------------------------------------------------- Domain Connect ---

const DC_TIMEOUT_MS = 4000;
const DC_MAX_BYTES = 64 * 1024;

const isPrivateAddress = (address) => {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = address.toLowerCase();
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe8")
    || v6.startsWith("fe9") || v6.startsWith("fea") || v6.startsWith("feb") || v6.startsWith("::ffff:");
};

/**
 * `_domainconnect` değeri müşteri denetimindedir (SSRF yüzeyi): yalnız genel DNS adı,
 * https, IP/iç ad yok; çözümlenen adresler özel aralıkta olamaz, yönlendirme izlenmez.
 */
async function safeDomainConnectHost(raw, resolver) {
  const value = String(raw ?? "").trim().replace(/^https:\/\//i, "").replace(/\/+$/, "");
  if (!/^[a-z0-9.-]+$/i.test(value) || !value.includes(".") || net.isIP(value)) return null;
  const host = value.toLowerCase();
  if (/(^|\.)(localhost|local|internal|lan|home|corp|test|invalid|example)$/.test(host)) return null;
  const addresses = [];
  for (const method of ["resolve4", "resolve6"]) {
    try { addresses.push(...await resolver[method](host)); } catch { /* yok sayılır */ }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) return null;
  return host;
}

async function readBoundedJson(response) {
  const text = await response.text();
  if (text.length > DC_MAX_BYTES) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Domain Connect keşfi: { host, urlSyncUX, providerId, providerName } ya da null. Hata fırlatmaz. */
export async function discoverDomainConnect(zone, { resolver = dns, fetch: fetchImpl = globalThis.fetch } = {}) {
  try {
    const name = `_domainconnect.${zone}`;
    let raw = null;
    try {
      const txt = await resolver.resolveTxt(name);
      raw = (txt ?? []).map((chunks) => (Array.isArray(chunks) ? chunks.join("") : String(chunks)))[0] ?? null;
    } catch { raw = null; }
    if (!raw) {
      try {
        raw = (await resolver.resolveCname(name))?.[0] ?? null;
      } catch { raw = null; }
    }
    if (!raw) return null;
    const host = await safeDomainConnectHost(raw, resolver);
    if (!host) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DC_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`https://${host}/v2/${encodeURIComponent(zone)}/settings`, {
        redirect: "manual", signal: controller.signal, headers: { accept: "application/json" },
      });
      if (!response.ok) return null;
      const settings = await readBoundedJson(response);
      const urlSyncUX = typeof settings?.urlSyncUX === "string" ? settings.urlSyncUX : null;
      if (!urlSyncUX) return null;
      let parsed;
      try { parsed = new URL(urlSyncUX); } catch { return null; }
      if (parsed.protocol !== "https:" || net.isIP(parsed.hostname)) return null;
      return {
        host,
        urlSyncUX: urlSyncUX.replace(/\/+$/, ""),
        providerId: String(settings.providerId ?? ""),
        providerName: String(settings.providerDisplayName ?? settings.providerName ?? ""),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export const domainConnectEnabled = (env = process.env) => String(env.DOMAIN_CONNECT_ENABLED ?? "").trim().toLowerCase() === "true";

/**
 * Sözleşme: { domain, zone, nameservers, provider: {id,name,dashboardUrl}|null, methods }.
 * `domainConnect` (sunucu içi) yalnız keşif başarılıysa döner; rota onu yanıta koymaz.
 * Seçenekler: resolver, fetch, registeredDomains (kullanıcının ACTIVE kayıtları), env.
 */
export async function detectDnsProvider(domainInput, {
  resolver = dns, fetch: fetchImpl = globalThis.fetch, registeredDomains = [], env = process.env,
} = {}) {
  const domain = normalizeCustomDomain(domainInput);
  const { zone, nameservers } = await findZone(domain, resolver);
  const entry = matchDnsProvider(nameservers);

  const methods = [];
  if (ownsRegisteredZone(zone, registeredDomains)) methods.push("REGISTRAR_OWNED");
  if (entry?.method === "CLOUDFLARE_TOKEN") methods.push("CLOUDFLARE_TOKEN");
  let domainConnect = null;
  if (domainConnectEnabled(env)) {
    domainConnect = await discoverDomainConnect(zone, { resolver, fetch: fetchImpl });
    if (domainConnect) methods.push("DOMAIN_CONNECT");
  }
  methods.push("MANUAL");

  return {
    domain,
    zone,
    nameservers,
    provider: entry
      ? { id: entry.id, name: entry.name, dashboardUrl: entry.dashboardUrl ? entry.dashboardUrl.replaceAll("{domain}", zone) : null }
      : null,
    methods,
    domainConnect,
  };
}

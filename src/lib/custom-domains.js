import dns from "node:dns/promises";
import net from "node:net";
import { domainToASCII } from "node:url";
import { txtValueMatches } from "./dns-txt.js";

export class CustomDomainError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const invalid = () => new CustomDomainError(
  "CUSTOM_DOMAIN_INVALID",
  "Geçerli bir alan adı girin (ör. example.com)",
);

function hostnameFromUrl(value) {
  try {
    return new URL(value).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    throw invalid();
  }
}

/** Kullanıcı girdisini tek, küçük harfli ve www'siz kanonik ada çevirir. */
export function normalizeCustomDomain(input) {
  const raw = String(input ?? "").trim();
  if (!raw || raw.length > 253 || /\s/.test(raw)) throw invalid();

  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw invalid();
  }

  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.port ||
    (url.pathname && url.pathname !== "/") || url.search || url.hash
  ) throw invalid();

  let hostname = domainToASCII(url.hostname).toLowerCase().replace(/\.$/, "");
  if (hostname.startsWith("www.")) hostname = hostname.slice(4);
  if (
    !hostname || hostname.length > 253 || net.isIP(hostname) ||
    !hostname.includes(".") || hostname === "localhost" || hostname.endsWith(".localhost")
  ) throw invalid();

  const labels = hostname.split(".");
  if (labels.some((label) =>
    !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  )) throw invalid();

  return hostname;
}

// Çıplak (apex) alan adı sayılan iki seviyeli bilinen son ekler.
const TWO_LEVEL_SUFFIXES = new Set([
  "com.tr", "net.tr", "org.tr", "gen.tr", "web.tr", "biz.tr", "info.tr", "av.tr",
  "bel.tr", "edu.tr", "gov.tr", "k12.tr", "co.uk", "org.uk", "com.au", "net.au",
  "co.nz", "com.br", "co.jp", "co.za", "com.cn", "com.mx",
]);

/** Ad iki etiketten oluşuyorsa ya da bilinen iki seviyeli son ek + 1 etiketse apex sayılır. */
export function isLikelyApex(hostname) {
  const labels = String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length < 2 || labels.some((label) => !label)) return false;
  if (labels.length === 2) return true;
  return labels.length === 3 && TWO_LEVEL_SUFFIXES.has(labels.slice(1).join("."));
}

export function customDomainUrls(customDomain, managedDomain, { includeWww = true } = {}) {
  const canonical = normalizeCustomDomain(customDomain);
  const managedHost = hostnameFromUrl(managedDomain);
  if (canonical === managedHost || `www.${canonical}` === managedHost) {
    throw new CustomDomainError("CUSTOM_DOMAIN_INVALID", "Otomatik DeployVera adresi özel alan adı olarak kullanılamaz");
  }
  return [
    String(managedDomain).replace(/\/+$/, ""),
    `https://${canonical}`,
    ...(includeWww ? [`https://www.${canonical}`] : []),
  ];
}

const settledValues = async (resolver, method, hostname) => {
  try {
    const values = await resolver[method](hostname);
    if (!Array.isArray(values)) return [];
    if (method === "resolveTxt") return values;
    return values.map((value) => String(value).toLowerCase().replace(/\.$/, ""));
  } catch (error) {
    if (["ENODATA", "ENOTFOUND", "ESERVFAIL", "ETIMEOUT", "EREFUSED"].includes(error?.code)) return [];
    throw error;
  }
};

export async function pointsTo(hostname, target, resolver) {
  const cnames = await settledValues(resolver, "resolveCname", hostname);
  if (cnames.includes(target)) return true;

  const [host4, host6, target4, target6] = await Promise.all([
    settledValues(resolver, "resolve4", hostname),
    settledValues(resolver, "resolve6", hostname),
    settledValues(resolver, "resolve4", target),
    settledValues(resolver, "resolve6", target),
  ]);
  const targetAddresses = new Set([...target4, ...target6]);
  return [...host4, ...host6].some((address) => targetAddresses.has(address));
}

/** Gerçekten bağlanan adlar (çıplak ad, varsa www) yönetilen adrese yönlenmiş olmalı. */
export async function verifyCustomDomainDns(customDomain, managedDomain, resolver = dns, { includeWww = true } = {}) {
  const canonical = normalizeCustomDomain(customDomain);
  const target = hostnameFromUrl(managedDomain);
  const names = includeWww ? [canonical, `www.${canonical}`] : [canonical];
  const checks = await Promise.all(names.map((name) => pointsTo(name, target, resolver)));
  const missing = names.filter((_, index) => !checks[index]);
  if (missing.length) {
    throw new CustomDomainError(
      "CUSTOM_DOMAIN_DNS_NOT_READY",
      `${missing.join(", ")} DNS kaydı ${target} adresine yönlenmiyor`,
    );
  }
  return { canonical, target, names };
}

/** Her bağlı ad için hedefe yönlenme durumunu döndürür (hata fırlatmaz). */
export async function checkCustomDomainRouting(customDomain, managedDomain, resolver = dns, { includeWww = true } = {}) {
  const canonical = normalizeCustomDomain(customDomain);
  const target = hostnameFromUrl(managedDomain);
  const names = includeWww ? [canonical, `www.${canonical}`] : [canonical];
  const checks = await Promise.all(names.map(async (hostname) => ({
    hostname,
    pointsToTarget: await pointsTo(hostname, target, resolver),
  })));
  return { target, checks };
}

/**
 * Kullanıcının oluşturması gereken DNS kayıtları (sıralı): TXT sahiplik,
 * apex için A/AAAA (hedefin çözülen adresleri) ya da alt alan için CNAME,
 * includeWww ise www CNAME. Sahiplik kanıtlıysa (token yok) TXT atlanır.
 */
export async function buildCustomDomainRecords({ domain, includeWww, token, managedDomain, resolver = dns }) {
  const canonical = normalizeCustomDomain(domain);
  const dnsTarget = hostnameFromUrl(managedDomain);
  const records = [];
  if (token) {
    records.push({ type: "TXT", name: `_deployvera.${canonical}`, value: String(token), purpose: "OWNERSHIP" });
  }
  if (isLikelyApex(canonical)) {
    const [v4, v6] = await Promise.all([
      settledValues(resolver, "resolve4", dnsTarget),
      settledValues(resolver, "resolve6", dnsTarget),
    ]);
    const addresses = [...new Set(v4)].map((value) => ({ type: "A", value }))
      .concat([...new Set(v6)].map((value) => ({ type: "AAAA", value })));
    if (addresses.length) {
      for (const { type, value } of addresses) {
        records.push({ type, name: canonical, value, purpose: "ROUTING", note: "APEX_A_RECORD" });
      }
    } else {
      // Hedef çözülemedi: ALIAS/ANAME/CNAME flattening destekleyen sağlayıcılar için hedef adı verilir.
      records.push({ type: "CNAME", name: canonical, value: dnsTarget, purpose: "ROUTING" });
    }
  } else {
    records.push({ type: "CNAME", name: canonical, value: dnsTarget, purpose: "ROUTING" });
  }
  if (includeWww) {
    records.push({ type: "CNAME", name: `www.${canonical}`, value: dnsTarget, purpose: "ROUTING" });
  }
  return records;
}

/**
 * Hesap alan adı için joker yönlendirme kaydı (Part C). `edgeTarget` Traefik'in
 * karşıladığı ortak uç adresidir; HTTP-01 sertifikası her bağlı ad için ayrı alınır.
 */
export function buildWildcardRecord(domain, edgeTarget) {
  return {
    type: "CNAME",
    name: `*.${normalizeCustomDomain(domain)}`,
    value: String(edgeTarget).toLowerCase().replace(/\.$/, ""),
    purpose: "ROUTING",
    note: "WILDCARD",
  };
}

/** Benzersiz TXT challenge alan adının gerçek DNS sahibince yayınlandığını doğrular. */
export async function verifyCustomDomainOwnership(customDomain, token, resolver = dns) {
  const canonical = normalizeCustomDomain(customDomain);
  const recordName = `_deployvera.${canonical}`;
  const records = await settledValues(resolver, "resolveTxt", recordName);
  // Tırnaklı/boşluklu yapıştırılmış değerler normalleştirilir; yalnızca tam eşitlik geçer.
  if (!records.some((record) => txtValueMatches(record, token))) {
    throw new CustomDomainError(
      "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY",
      `${recordName} TXT kaydı doğrulama değerini içermiyor`,
    );
  }
  return { canonical, recordName };
}

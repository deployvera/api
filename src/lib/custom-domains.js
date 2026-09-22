import dns from "node:dns/promises";
import net from "node:net";
import { domainToASCII } from "node:url";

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

  const canonical = normalizeCustomDomain(customDomain);
  const managedHost = hostnameFromUrl(managedDomain);
  if (canonical === managedHost || `www.${canonical}` === managedHost) {
    throw new CustomDomainError("CUSTOM_DOMAIN_INVALID", "Otomatik DeployVera adresi özel alan adı olarak kullanılamaz");
  }
  return [
    String(managedDomain).replace(/\/+$/, ""),
    `https://${canonical}`,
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

  const canonical = normalizeCustomDomain(customDomain);
  const target = hostnameFromUrl(managedDomain);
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

/** Benzersiz TXT challenge alan adının gerçek DNS sahibince yayınlandığını doğrular. */
export async function verifyCustomDomainOwnership(customDomain, token, resolver = dns) {
  const canonical = normalizeCustomDomain(customDomain);
  const recordName = `_deployvera.${canonical}`;
  const records = await settledValues(resolver, "resolveTxt", recordName);
    throw new CustomDomainError(
      "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY",
      `${recordName} TXT kaydı doğrulama değerini içermiyor`,
    );
  }
  return { canonical, recordName };
}

import dns from "node:dns/promises";
import { withUser } from "./db-context.js";
import { isLikelyApex } from "./custom-domains.js";
import { AccountDomainError, hostUnderDomain } from "./account-domain-core.js";
import { listAccountDomains } from "./account-domains.js";
import { prepareCustomDomainVerification } from "./deployments.js";
import { activeRegistrar } from "./domain-registrations.js";
import { RegistrarError } from "./registrar/index.js";
import { createCloudflareDns } from "./cloudflare-dns.js";
import {
  DnsProviderError, detectDnsProvider, discoverDomainConnect, domainConnectEnabled, findZone,
} from "./dns-providers.js";
import { buildDomainConnectUrl } from "./domain-connect.js";
import { checkRecordsSeen } from "./dns-check.js";
import redisClient from "../config/redis.js";
import { accountDomainEdgeTarget } from "./account-domain-core.js";

// Part D: hedefin kayıtlarını çöz, yöntemi seç, uygula. Yalnız çağıranın kendi
// dağıtımı / hesap alan adı (withUser + userId süzgeci); başka kiracıya dokunulmaz.

const unsupported = (message = "Bu alan adı için otomatik kurulum desteklenmiyor") =>
  new DnsProviderError("DNS_AUTOSETUP_UNSUPPORTED", message);

/** Kullanıcının ACTIVE kayıtlı alan adları. */
export async function listActiveRegisteredDomains(userId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT domain FROM domain_registrations WHERE user_id = ${userId} AND status = 'ACTIVE'
  `);
  return rows.map((row) => row.domain);
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Hedef → { kind, domain, records, ... }. Sahiplik: userId ile süzülmüş dağıtım/satır. */
export async function resolveTarget(userId, targetInput, { env = process.env, peek = false } = {}) {
  const target = asObject(targetInput);
  if (target.kind === "DEPLOYMENT") {
    let verification;
    try {
      verification = await prepareCustomDomainVerification(
        userId, String(target.deploymentId ?? ""), target.domain,
        peek ? { includeWww: target.includeWww, existingChallengeOnly: true } : { includeWww: target.includeWww, reuseChallenge: true },
      );
    } catch (error) {
      if (error?.code === "DNS_CHECK_NO_CHALLENGE") throw new DnsProviderError("DNS_CHECK_NO_CHALLENGE", error.message);
      throw error;
    }
    return {
      kind: "DEPLOYMENT", id: String(target.deploymentId), domain: verification.domain,
      records: verification.records ?? [], managedHost: verification.dnsTarget, includeWww: verification.includeWww,
    };
  }
  if (target.kind === "ACCOUNT_DOMAIN") {
    const { domains } = await listAccountDomains(userId, { env });
    const row = domains.find((item) => item.id === String(target.accountDomainId ?? ""));
    if (!row) throw new AccountDomainError("ACCOUNT_DOMAIN_NOT_FOUND", "Alan adı bulunamadı");
    return { kind: "ACCOUNT_DOMAIN", id: row.id, domain: row.domain, baseLabel: row.baseLabel ?? null, records: row.records };
  }
  throw new DnsProviderError("DNS_TARGET_INVALID", "Geçersiz hedef");
}

/** Alan adından apex'e kadar bölge adayları (en özgülden). */
export function zoneCandidates(domain) {
  const out = [];
  let candidate = domain;
  for (;;) {
    out.push(candidate);
    if (isLikelyApex(candidate)) return out;
    candidate = candidate.split(".").slice(1).join(".");
  }
}

/** POST /dns/auto-setup */
export async function applyAutoSetup(userId, input, {
  fetch: fetchImpl = globalThis.fetch, registrar = activeRegistrar(), env = process.env,
} = {}) {
  const body = asObject(input);
  const method = body.method;
  if (!["CLOUDFLARE_TOKEN", "REGISTRAR_OWNED"].includes(method)) throw unsupported();
  const target = await resolveTarget(userId, body.target, { env });
  const { records } = target;
  if (!records.length) return { applied: [], skipped: [] };

  if (method === "CLOUDFLARE_TOKEN") {
    if (typeof body.cloudflareToken !== "string" || !body.cloudflareToken.trim()) {
      throw new DnsProviderError("CLOUDFLARE_TOKEN_INVALID", "Cloudflare API token gerekli");
    }
    const client = createCloudflareDns(body.cloudflareToken, { fetch: fetchImpl });
    const { applied, skipped } = await client.apply({
      zoneCandidates: zoneCandidates(target.domain), records, replaceConflicts: body.replaceConflicts === true,
    });
    return { applied, skipped };
  }

  // REGISTRAR_OWNED: yalnız kullanıcının ACTIVE kaydı olan alan adı.
  if (!registrar?.supportsDns) throw unsupported();
  const registered = (await listActiveRegisteredDomains(userId))
    .filter((domain) => hostUnderDomain(target.domain, domain))
    .sort((a, b) => b.length - a.length)[0];
  if (!registered) throw unsupported("Bu alan adı DeployVera üzerinden kayıtlı değil");
  try {
    await registrar.setDnsRecords(registered, records.map(({ type, name, value }) => ({ type, name, value })));
  } catch (error) {
    if (error instanceof RegistrarError) throw new DnsProviderError("DNS_PROVIDER_ERROR", "Kayıt aracısı DNS kayıtlarını yazamadı");
    throw error;
  }
  return { applied: records, skipped: [] };
}

/** GET /dns/provider — yanıta `domainConnect` (sunucu içi) konmaz. */
export async function lookupDnsProvider(userId, domain, { resolver = dns, fetch: fetchImpl, env = process.env, registrar = activeRegistrar() } = {}) {
  const registeredDomains = registrar?.supportsDns ? await listActiveRegisteredDomains(userId) : [];
  const { domainConnect, ...result } = await detectDnsProvider(domain, { resolver, fetch: fetchImpl, registeredDomains, env });
  return result;
}

/** POST /dns/domain-connect/start → { url } */
export async function startDomainConnect(userId, input, { resolver = dns, fetch: fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const privateKey = env.DOMAIN_CONNECT_PRIVATE_KEY;
  if (!domainConnectEnabled(env) || !privateKey) throw unsupported();
  const body = asObject(input);
  const target = await resolveTarget(userId, body.target, { env });
  const { zone } = await findZone(target.domain, resolver);
  const discovered = await discoverDomainConnect(zone, { resolver, fetch: fetchImpl });
  if (!discovered) throw unsupported();

  const host = target.domain === zone ? "" : target.domain.slice(0, -(zone.length + 1));
  const find = (type, name) => target.records.find((record) => record.type === type && record.name === name);
  const txt = target.records.find((record) => record.type === "TXT");
  const variables = {};
  const groupIds = [];
  let serviceId;
  if (txt) { variables.token = txt.value; groupIds.push("ownership"); }

  if (target.kind === "ACCOUNT_DOMAIN") {
    // Şablon sahiplik TXT'sini ve jokeri aynı `host` altında yazar; taban alt alan adıyla
    // joker `*.<taban>` altına düşer, TXT kökte kalır. Şablon bunu ifade edemez: elle/Cloudflare kurulumu.
    if (target.baseLabel) throw unsupported();
    const wildcard = find("CNAME", `*.${target.domain}`);
    if (!wildcard) throw unsupported();
    serviceId = "account-domain";
    variables.target = wildcard.value;
    groupIds.push("wildcard");
  } else {
    const apexA = find("A", target.domain);
    const own = find("CNAME", target.domain);
    const www = find("CNAME", `www.${target.domain}`);
    if (!apexA && !own) throw unsupported();
    if (apexA) {
      serviceId = "hosting";
      variables.ip = apexA.value;
      groupIds.push("apex");
      if (www) { variables.target = www.value; groupIds.push("www"); }
    } else {
      if (!host) throw unsupported(); // apex CNAME (flattening) şablonda yok
      serviceId = "hosting-subdomain";
      variables.target = own.value;
      groupIds.push("subdomain");
    }
  }

  const panel = String(env.PANEL_URL || env.CORS_ORIGIN || "").split(",")[0].trim().replace(/\/+$/, "");
  const redirectUri = String(env.DOMAIN_CONNECT_REDIRECT_URL || (panel ? `${panel}/clientarea/domains` : "")).trim();
  const url = buildDomainConnectUrl({
    urlSyncUX: discovered.urlSyncUX, serviceId, domain: zone, host, variables, groupIds,
    redirectUri: redirectUri || undefined, state: `${target.kind}:${target.id}`, privateKey,
  });
  return { url };
}

const CHECK_CACHE_SECONDS = 5;

/** POST /dns/check — salt okunur; sonuç (kullanıcı, hedef) başına 5 sn Redis önbelleğinde. */
export async function checkTarget(userId, input, { resolver = dns, env = process.env, cache = redisClient } = {}) {
  const body = asObject(input);
  const target = await resolveTarget(userId, body.target, { env, peek: true });
  const key = `dns-check:${userId}:${target.kind}:${target.id}:${target.domain}:${target.includeWww ?? ""}`;
  try {
    const cached = await cache.get(key);
    if (cached) return JSON.parse(cached);
  } catch { /* önbellek yoksa doğrudan sorgula */ }
  const managedHost = target.managedHost ?? accountDomainEdgeTarget(env);
  const { records, ready } = await checkRecordsSeen(target.records, { managedHost, resolver });
  const result = { records, ready, checkedAt: new Date().toISOString() };
  try { await cache.set(key, JSON.stringify(result), { EX: CHECK_CACHE_SECONDS }); } catch { /* en iyi çaba */ }
  return result;
}

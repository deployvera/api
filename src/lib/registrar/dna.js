import { RegistrarError } from "./errors.js";

/**
 * Domain Name API (domainnameapi.com, Atak Domain) REST istemcisi.
 *
 * Kaynak: resmi OpenAPI belgesi https://api.domainresellerapi.com/swagger/v1/swagger.json
 * (OTE: https://ote.domainresellerapi.com). Kimlik: her istekte `X-API-KEY` ve
 * `__reseller` başlıkları (Reseller ID + API anahtarı; panel parolası değil).
 *
 * Resmi `nodejs-dna` SDK'sı bilinçli olarak eklenmedi: varsayılan Sentry
 * telemetrisi gönderiyor, TLS doğrulamasını kapatıyor ve axios getiriyor.
 * Gereken yedi uç nokta için küçük, zaman aşımlı, katı-TLS bir fetch istemcisi
 * yeterli. Hiçbir çağrıda kimlik bilgisi, istek gövdesi ya da kişi verisi
 * günlüğe/hata mesajına yazılmaz.
 */

const PROD_URL = "https://api.domainresellerapi.com/api/v1";
const OTE_URL = "https://ote.domainresellerapi.com/api/v1";
const AVAILABILITY_CHUNK = 50;
const TLD_PAGE = 200;
const TLD_MAX_PAGES = 10;

const STATUS_BY_NUMBER = {
  0: "Active", 1: "WaitingForRegistration", 2: "WaitingForDocument",
  3: "WaitingForIncomingTransfer", 4: "TransferredOut", 7: "PendingDelete",
  8: "Deleted", 9: "ConfirmationEmailSend", 11: "WaitingForOutgoingTransfer",
  12: "PendingHold", 15: "ModificationPending", 18: "InCase", 19: "PendingRestore",
};

export const normalizeDnaStatus = (value) => {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return STATUS_BY_NUMBER[Number(text)] ?? text;
  return text;
};

const toDate = (value) => {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

const money = (item) => {
  const amount = Number(item?.price);
  const currency = String(item?.currency || "").toUpperCase();
  return Number.isFinite(amount) && amount > 0 && /^[A-Z]{3}$/.test(currency) ? { currency, amount } : null;
};

const firstPeriod = (list) => {
  const items = (Array.isArray(list) ? list : list ? [list] : []).filter(Boolean);
  return items.find((item) => Number(item.period) === 1) ?? null;
};

/** Hata kodu yalnız HTTP durumundan ve genel kalıplardan türetilir; ham gövde saklanmaz. */
function classifyRejection(text) {
  const message = String(text || "").toLowerCase();
  if (/balance|bakiye|insufficient|deposit/.test(message)) return "REGISTRAR_BALANCE";
  if (/not available|unavailable|already|taken|reserved|müsait değil|kayıtlı/.test(message)) return "DOMAIN_UNAVAILABLE_AT_REGISTRAR";
  if (/not found|bulunamad/.test(message)) return "REGISTRAR_NOT_FOUND";
  return "REGISTRAR_REJECTED";
}

export function createDnaRegistrar(env = process.env, fetchImpl = globalThis.fetch) {
  const resellerId = String(env.DNA_RESELLER_ID || env.DNA_USERNAME || "").trim();
  const apiKey = String(env.DNA_API_KEY || env.DNA_PASSWORD || "").trim();
  if (!resellerId || !apiKey || typeof fetchImpl !== "function") return null;

  const baseUrl = String(env.DNA_TEST_MODE || "").toLowerCase() === "true" ? OTE_URL : PROD_URL;
  const timeoutMs = Math.min(60_000, Math.max(2_000, Number(env.DNA_TIMEOUT_MS) || 15_000));
  const privacyDefault = String(env.DNA_PRIVACY || "").toLowerCase() === "true";

  async function request(method, path, { query, body } = {}) {
    const url = new URL(`${baseUrl}/${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          "X-API-KEY": apiKey,
          __reseller: resellerId,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new RegistrarError(timedOut ? "REGISTRAR_TIMEOUT" : "REGISTRAR_UNREACHABLE", { retryable: true });
    }

    let payload = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = null; }
    }
    if (response.ok) return payload;

    const status = response.status;
    if (status === 401 || status === 403) throw new RegistrarError("REGISTRAR_AUTH", { status });
    if (status === 429 || status >= 500) throw new RegistrarError("REGISTRAR_UNAVAILABLE", { retryable: true, status });
    if (status === 404) throw new RegistrarError("REGISTRAR_NOT_FOUND", { status });
    const detail = payload?.error?.message ?? payload?.message ?? "";
    throw new RegistrarError(classifyRejection(detail), { status });
  }

  async function checkAvailability(domains) {
    const names = [...new Set(domains.map((name) => String(name).toLowerCase()))];
    const results = [];
    for (let index = 0; index < names.length; index += AVAILABILITY_CHUNK) {
      const chunk = names.slice(index, index + AVAILABILITY_CHUNK);
      const response = await request("POST", "domains/bulk-search", {
        body: chunk.map((domainName) => ({ domainName })),
      });
      const infos = Array.isArray(response) ? response : Array.isArray(response?.infos) ? response.infos : [];
      for (const info of infos) {
        if (!info || typeof info !== "object") continue;
        const status = String(info.status ?? "").toLowerCase();
        results.push({
          domain: String(info.domainName || "").toLowerCase(),
          available: ["available", "1", "true"].includes(status),
          premium: info.isPremium === true,
          documentRequired: info.isDocumentRequired === true,
          reason: info.reason ? String(info.reason).slice(0, 120) : null,
        });
      }
    }
    return results;
  }

  async function listTlds() {
    const tlds = [];
    for (let page = 0; page < TLD_MAX_PAGES; page += 1) {
      const response = await request("GET", "products/tlds", {
        query: { MaxResultCount: TLD_PAGE, SkipCount: page * TLD_PAGE },
      });
      const items = Array.isArray(response?.items) ? response.items : [];
      for (const item of items) {
        const group = Array.isArray(item.prices) ? item.prices[0] : null;
        tlds.push({
          tld: String(item.name || "").toLowerCase().replace(/^\./, ""),
          saleAllowed: item.isSaleAllowed !== false,
          minYears: Number(item.minRegistrationPeriod) || 1,
          maxYears: Number(item.maxRegistrationPeriod) || 10,
          requiresDocument: item.isRequireDocument === true,
          privacyAvailable: item.isPrivacyAvailable === true,
          costs: {
            register: money(firstPeriod(group?.register)),
            renew: money(firstPeriod(group?.renew)),
          },
        });
      }
      if (items.length < TLD_PAGE) break;
    }
    return tlds.filter((entry) => entry.tld);
  }

  async function getDomain(domain) {
    let info;
    try {
      info = await request("GET", "domains/info", { query: { DomainName: domain } });
    } catch (error) {
      // Hesapta olmayan ad "yok" demektir; diğer hatalar çağırana gider.
      if (error instanceof RegistrarError && error.code === "REGISTRAR_NOT_FOUND") return null;
      throw error;
    }
    if (!info || typeof info !== "object" || !info.domainName) return null;
    const status = normalizeDnaStatus(info.statusCode || info.status);
    return {
      domain: String(info.domainName).toLowerCase(),
      status,
      active: status.toLowerCase() === "active",
      expiresAt: toDate(info.expirationDate),
      nameServers: Array.isArray(info.nameservers) ? info.nameservers.map(String) : [],
      ref: info.objectId ? String(info.objectId) : null,
    };
  }

  /** Kişi: { firstName, lastName, email, phoneCountryCode, phone, address, city, state, country, postalCode } */
  async function register({ domain, years, registrant, nameServers = [], privacy = privacyDefault }) {
    const contact = (type) => ({
      contactType: type,
      firstName: registrant.firstName,
      lastName: registrant.lastName,
      companyName: "",
      eMail: registrant.email,
      address: registrant.address,
      city: registrant.city,
      state: registrant.state || registrant.city,
      country: registrant.country,
      postalCode: registrant.postalCode,
      phoneCountryCode: registrant.phoneCountryCode,
      phone: registrant.phone,
      faxCountryCode: "",
      fax: "",
      discloseFlag: false,
    });
    const response = await request("POST", "domains/register-with-contacts", {
      body: {
        domainName: domain,
        period: years,
        nameServers: nameServers.length ? nameServers : ["ns1.domainnameapi.com", "ns2.domainnameapi.com"],
        contacts: ["Admin", "Tech", "Billing", "Registrant"].map(contact),
        tldAttributes: {},
      },
    });
    if (response && response.success === false) {
      throw new RegistrarError(classifyRejection(response.message));
    }
    const status = normalizeDnaStatus(response?.status);
    if (privacy) {
      // En iyi çaba: WHOIS gizliliği başarısız olsa kayıt geçerli kalır.
      await request("POST", "domains/privacy", { body: { domainName: domain, privacyStatus: true } }).catch(() => {});
    }
    return {
      ref: response?.domainId ? String(response.domainId) : null,
      expiresAt: toDate(response?.expirationDate),
      status,
    };
  }

  /** DNS barındırma: bölge kayıtları + bölgeyi uygulama (ad sunucularını sisteme çevirir). */
  async function setDnsRecords(domain, records) {
    const relative = (name) => {
      const fqdn = String(name).toLowerCase().replace(/\.$/, "");
      if (fqdn === domain) return "@";
      return fqdn.endsWith(`.${domain}`) ? fqdn.slice(0, -(domain.length + 1)) : fqdn;
    };
    const groups = new Map();
    for (const record of records) {
      const key = `${record.type}|${relative(record.name)}`;
      const group = groups.get(key) ?? { type: record.type, name: relative(record.name), contents: [] };
      group.contents.push(String(record.value));
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const zoneStruct = { name: group.name, ttl: 3600, type: group.type, contents: group.contents };
      try {
        await request("POST", "domains/zones", { query: { domainName: domain }, body: { zoneStruct } });
      } catch (error) {
        // Kayıt varsa güncelle (idempotent yeniden deneme).
        if (!(error instanceof RegistrarError) || error.retryable || error.code === "REGISTRAR_AUTH") throw error;
        await request("PUT", "domains/zones", {
          query: { domainName: domain, recordName: group.name },
          body: { zoneStruct },
        });
      }
    }
    await request("POST", "domains/zones/apply", { query: { domainName: domain } });
  }

  return {
    name: "dna",
    supportsDns: true,
    checkAvailability,
    listTlds,
    getDomain,
    register,
    setDnsRecords,
  };
}

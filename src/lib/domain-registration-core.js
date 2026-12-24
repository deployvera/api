import { domainToASCII } from "node:url";
import { RegistrarError } from "./registrar/errors.js";

/**
 * Alan adı kaydının veritabanından ve ağdan bağımsız çekirdeği: girdi
 * normalleştirme, fiyat/ek seçimi, kayıt sahibi (registrant) kişisi, hata
 * sınıflandırma ve kayıt durum makinesi. Veritabanı katmanı
 * domain-registrations.js içindedir; testler bu dosyayı sahte registrar ve
 * sahte depo ile çalıştırır (canlı çağrı yok).
 */

export class DomainRegistrationError extends Error {
  constructor(code, message = code, extra = {}) {
    super(message);
    this.name = "DomainRegistrationError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const invalid = (message = "Geçerli bir alan adı ya da ad girin") =>
  new DomainRegistrationError("DOMAIN_INVALID", message);

export const MAX_SEARCH_RESULTS = 10;
export const MAX_REGISTRATION_ATTEMPTS = 5;
export const MAX_BIND_ATTEMPTS = 12;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PREFERRED_TLDS = ["com", "net", "org", "io", "dev", "app", "co", "xyz", "info", "online", "site", "com.tr", "net.tr", "org.tr"];

/** .tr uzantıları TRABIS kimlik öznitelikleri ister; bu iterasyonda satılmaz. */
export const isUnsupportedTld = (tld) => tld === "tr" || tld.endsWith(".tr");

/**
 * Arama girdisi: tek etiket ("ornek") ya da tam ad ("ornek.com"). URL, yol,
 * www. ve büyük/küçük harf temizlenir; IDN punycode'a çevrilir.
 */
export function normalizeDomainQuery(input) {
  let text = String(input ?? "").trim().toLowerCase();
  if (!text || text.length > 253 || /\s/.test(text)) throw invalid();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/, 1)[0].replace(/\.$/, "");
  if (text.includes("@") || text.includes(":")) throw invalid();
  const ascii = domainToASCII(text);
  if (!ascii) throw invalid();
  const withoutWww = ascii.startsWith("www.") ? ascii.slice(4) : ascii;
  const labels = withoutWww.split(".");
  if (labels.some((label) => !LABEL.test(label))) throw invalid();
  return labels.length === 1
    ? { kind: "label", label: labels[0] }
    : { kind: "domain", domain: labels.join(".") };
}

const priceRow = (row) => ({
  tld: String(row.tld),
  currency: String(row.currency).trim(),
  register: Number(row.register_price ?? row.register),
  renew: Number(row.renew_price ?? row.renew),
});

/** En uzun satış ekiyle ayırır; kalan kısım tek etiket olmalı. Satılmıyorsa null. */
export function splitSaleDomain(domain, prices) {
  const name = String(domain).toLowerCase();
  const candidates = prices.map(priceRow).filter((row) => name.endsWith(`.${row.tld}`))
    .sort((a, b) => b.tld.length - a.tld.length);
  for (const row of candidates) {
    const label = name.slice(0, name.length - row.tld.length - 1);
    if (label && !label.includes(".") && LABEL.test(label)) return { label, tld: row.tld, price: row };
  }
  return null;
}

/** Tek etiket için aranacak uzantılar: fiyatlı olanlar, tercih sırası + ucuzluk, en çok 10. */
export function selectSearchTlds(prices, max = MAX_SEARCH_RESULTS) {
  const rank = (tld) => {
    const index = PREFERRED_TLDS.indexOf(tld);
    return index === -1 ? PREFERRED_TLDS.length : index;
  };
  return prices.map(priceRow)
    .filter((row) => Number.isFinite(row.register) && row.register > 0 && !isUnsupportedTld(row.tld))
    .sort((a, b) => rank(a.tld) - rank(b.tld) || a.register - b.register || a.tld.localeCompare(b.tld))
    .slice(0, max);
}

/** Kayıt sorgusuna gidecek adlar ve satılmayan tam ad. */
export function planSearch(query, prices) {
  const parsed = normalizeDomainQuery(query);
  if (parsed.kind === "label") {
    const rows = selectSearchTlds(prices);
    return { query: parsed.label, names: rows.map((row) => `${parsed.label}.${row.tld}`), notSold: [] };
  }
  const split = splitSaleDomain(parsed.domain, prices);
  return split
    ? { query: parsed.domain, names: [parsed.domain], notSold: [] }
    : { query: parsed.domain, names: [], notSold: [parsed.domain] };
}

export function buildSearchResults(plan, prices, availability, taxRate) {
  const byName = new Map(availability.map((entry) => [entry.domain, entry]));
  const results = [];
  for (const name of plan.names) {
    const split = splitSaleDomain(name, prices);
    const entry = byName.get(name);
    let reason = null;
    let available = false;
    if (!entry || entry.documentRequired || isUnsupportedTld(split.tld)) reason = "UNSUPPORTED";
    else if (entry.premium) reason = "PREMIUM";
    else if (!entry.available) reason = "TAKEN";
    else available = true;
    results.push({
      domain: name,
      tld: split.tld,
      available,
      price: { currency: split.price.currency, register: split.price.register, renew: split.price.renew, taxRate },
      reason,
    });
  }
  for (const name of plan.notSold) {
    results.push({ domain: name, tld: name.slice(name.indexOf(".") + 1), available: false, price: null, reason: "NOT_SOLD" });
  }
  return results;
}

// ------------------------------------------------------- kayıt sahibi (WHOIS) ----

// Yaygın ülkeler için çağrı kodları; bilinmeyen ülke için telefon "eksik" sayılır.
const DIAL = {
  TR: "90", US: "1", CA: "1", GB: "44", DE: "49", FR: "33", NL: "31", ES: "34", IT: "39", PT: "351",
  BE: "32", AT: "43", CH: "41", SE: "46", NO: "47", DK: "45", FI: "358", IE: "353", PL: "48", CZ: "420",
  GR: "30", RO: "40", BG: "359", HU: "36", UA: "380", RU: "7", AE: "971", SA: "966", QA: "974", IL: "972",
  EG: "20", IN: "91", PK: "92", CN: "86", JP: "81", KR: "82", SG: "65", AU: "61", NZ: "64", BR: "55",
  MX: "52", AR: "54", ZA: "27", AZ: "994", GE: "995", KZ: "7", CY: "357", LU: "352",
};

let countryNames;
function countryCode(value) {
  const text = String(value ?? "").trim();
  if (/^[A-Za-z]{2}$/.test(text)) return text.toUpperCase();
  if (!countryNames) {
    countryNames = new Map();
    for (const locale of ["en", "tr"]) {
      const display = new Intl.DisplayNames([locale], { type: "region" });
      for (let a = 65; a <= 90; a += 1) {
        for (let b = 65; b <= 90; b += 1) {
          const code = String.fromCharCode(a, b);
          const name = display.of(code);
          if (name && name !== code) countryNames.set(name.toLocaleLowerCase(locale === "tr" ? "tr-TR" : "en-US"), code);
        }
      }
    }
    countryNames.set("turkey", "TR");
    countryNames.set("turkiye", "TR");
  }
  return countryNames.get(text.toLocaleLowerCase("tr-TR")) ?? countryNames.get(text.toLocaleLowerCase("en-US")) ?? null;
}

function splitPhone(raw, country) {
  const dial = DIAL[country];
  if (!dial) return null;
  const text = String(raw ?? "").trim();
  let digits = text.replace(/\D/g, "");
  if (!digits) return null;
  const international = text.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (international) {
    if (!digits.startsWith(dial)) return null;
    digits = digits.slice(dial.length);
  } else if (digits.startsWith(dial) && digits.length >= dial.length + 9) {
    digits = digits.slice(dial.length);
  }
  digits = digits.replace(/^0+/, "");
  return digits.length >= 6 && digits.length <= 14 ? { phoneCountryCode: dial, phone: digits } : null;
}

/** Hesap profilinden registrar kişisi; eksik alanlar `missing` listesinde döner. */
export function registrantFromProfile(profile) {
  const present = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const country = countryCode(profile?.country);
  const phone = country ? splitPhone(profile?.phone, country) : null;
  const fields = {
    name: present(profile?.name),
    surname: present(profile?.surname),
    email: present(profile?.email),
    phone,
    address: present(profile?.address),
    city: present(profile?.city),
    country,
    zip: present(profile?.zip),
  };
  const missing = Object.entries(fields).filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) return { registrant: null, missing };
  return {
    registrant: {
      firstName: fields.name,
      lastName: fields.surname,
      email: fields.email,
      phoneCountryCode: phone.phoneCountryCode,
      phone: phone.phone,
      address: fields.address,
      city: fields.city,
      state: fields.city,
      country,
      postalCode: fields.zip,
    },
    missing: [],
  };
}

// ----------------------------------------------------------- durum makinesi ----

/** 60 sn, 2 dk, 4 dk … en çok 6 saat. */
export const registrationBackoffSeconds = (attempts) =>
  Math.min(60 * 2 ** Math.max(0, Number(attempts) - 1), 6 * 3600);

/** 5 dk, 10 dk … en çok 2 saat (DNS yayılımı). */
export const bindBackoffSeconds = (attempts) =>
  Math.min(300 * 2 ** Math.max(0, Number(attempts) - 1), 2 * 3600);

const PENDING_STATUSES = new Set(["waitingforregistration", "confirmationemailsend", "modificationpending"]);

/** { code, retry } — retry false: yönetici incelemesi gerekir (FAILED). */
export function classifyFailure(error) {
  if (error instanceof DomainRegistrationError) return { code: error.code, retry: false };
  if (error instanceof RegistrarError) return { code: error.code, retry: Boolean(error.retryable) };
  return { code: "INTERNAL_ERROR", retry: true };
}

const isActiveRegistration = (status, expiresAt) =>
  String(status || "").toLowerCase() === "active" || (!status && Boolean(expiresAt));

/**
 * Tek siparişi kaydeder. İdempotent: registrar hesabımızda alan adını zaten
 * gösteriyorsa yeniden kayıt denenmez (çökme/zaman aşımı sonrası güvenli).
 */
async function registerOne(row, { store, registrar, loadRegistrant }) {
  const existing = await registrar.getDomain(row.domain);
  if (existing) {
    if (existing.active) {
      await store.complete(row.id, registrar.name, existing.ref, existing.expiresAt);
      return "ACTIVE";
    }
    const status = String(existing.status || "").toLowerCase();
    if (PENDING_STATUSES.has(status)) throw new RegistrarError("REGISTRY_PENDING", { retryable: true });
    const code = status === "waitingfordocument" ? "DOCUMENT_REQUIRED" : "REGISTRAR_STATE_UNEXPECTED";
    throw new DomainRegistrationError(code);
  }

  const registrant = await loadRegistrant(row.userId);
  const result = await registrar.register({ domain: row.domain, years: row.years, registrant });
  if (!isActiveRegistration(result.status, result.expiresAt)) {
    throw new RegistrarError("REGISTRY_PENDING", { retryable: true });
  }
  let expiresAt = result.expiresAt;
  let ref = result.ref;
  if (!expiresAt) {
    // Süre bilgisi kayıt yanıtında yoksa en iyi çabayla hesaptan okunur.
    const fresh = await registrar.getDomain(row.domain).catch(() => null);
    expiresAt = fresh?.expiresAt ?? null;
    ref = ref ?? fresh?.ref ?? null;
  }
  await store.complete(row.id, registrar.name, ref, expiresAt);
  return "ACTIVE";
}

async function bindOne(row, { store, registrar, buildDnsRecords, setCustomDomain, log }) {
  let bound = false;
  try {
    if (registrar.supportsDns && buildDnsRecords) {
      try {
        const records = await buildDnsRecords(row);
        if (records?.length) await registrar.setDnsRecords(row.domain, records);
      } catch (error) {
        // DNS yazımı bağlamayı engellemez; sonraki denemede yinelenir.
        log?.(`[domains] DNS kaydı yazılamadı (kayıt ${row.id}): ${error?.code ?? error?.name ?? "hata"}`);
      }
    }
    await setCustomDomain(row.userId, row.deploymentId, row.domain, {
      includeWww: row.includeWww,
      ownershipProven: true,
    });
    bound = true;
  } catch (error) {
    log?.(`[domains] alan adı projeye bağlanamadı (kayıt ${row.id}, deneme ${row.bindAttempts}): ${error?.code ?? error?.name ?? "hata"}`);
  }
  const retryIn = bound || row.bindAttempts >= MAX_BIND_ATTEMPTS ? null : bindBackoffSeconds(row.bindAttempts);
  await store.bindResult(row.id, bound, retryIn);
  return bound;
}

/** "Hesap alan adım olsun" siparişi: hesap alan adı satırı kurulur (en iyi çaba DNS; hata satırı bekletir). */
async function accountOne(row, { store, setupAccountDomain, log }) {
  let done = false;
  try {
    await setupAccountDomain(row);
    done = true;
  } catch (error) {
    log?.(`[domains] hesap alan adı kurulamadı (kayıt ${row.id}, deneme ${row.bindAttempts}): ${error?.code ?? error?.name ?? "hata"}`);
  }
  const retryIn = done || row.bindAttempts >= MAX_BIND_ATTEMPTS ? null : bindBackoffSeconds(row.bindAttempts);
  await store.bindResult(row.id, done, retryIn);
  return done;
}

/**
 * Faturalama döngüsünün alan adı adımı. `store` SQL işlevlerini (ya da
 * testte bellek içi eşdeğerini), `registrar` bağdaştırıcıyı sarar.
 */
export async function processDomainWork(deps) {
  const { store, registrar, log } = deps;
  const summary = { cancelled: 0, claimed: 0, registered: 0, failed: 0, retrying: 0, bound: 0, expired: 0 };

  summary.cancelled = await store.cancelUnpaid();
  summary.expired = await store.markExpired();
  if (!registrar) return summary;

  const rows = await store.claim({ limit: 10, maxAttempts: MAX_REGISTRATION_ATTEMPTS, leaseSeconds: 900 });
  summary.claimed = rows.length;
  for (const row of rows) {
    try {
      await registerOne(row, deps);
      summary.registered += 1;
    } catch (error) {
      const { code, retry } = classifyFailure(error);
      const status = await store.fail(
        row.id, code, retry ? registrationBackoffSeconds(row.attempts) : null, MAX_REGISTRATION_ATTEMPTS,
      );
      if (status === "FAILED") summary.failed += 1; else summary.retrying += 1;
      log?.(`[domains] kayıt ${row.id} deneme ${row.attempts}: ${code} → ${status ?? "?"}`);
    }
  }

  const bindRows = await store.bindClaim({ limit: 10, maxAttempts: MAX_BIND_ATTEMPTS, leaseSeconds: 600 });
  for (const row of bindRows) {
    if (await bindOne(row, deps)) summary.bound += 1;
  }
  if (store.accountClaim && deps.setupAccountDomain) {
    const accountRows = await store.accountClaim({ limit: 10, maxAttempts: MAX_BIND_ATTEMPTS, leaseSeconds: 600 });
    summary.accountDomains = 0;
    for (const row of accountRows) {
      if (await accountOne(row, deps)) summary.accountDomains += 1;
    }
  }
  return summary;
}

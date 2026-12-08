import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { getRegistrar, RegistrarError } from "./registrar/index.js";
import { internalMode } from "./internal-mode.js";
import { BILLING_CURRENCIES, currencyForCountry } from "./billing-region.js";
import { TAX_RATE } from "./invoices.js";
import { getBillingProfile } from "./profile.js";
import { recordLegalAcceptance } from "./legal-acceptance.js";
import { customDomainIneligibility, findDeployment, setCustomDomain } from "./deployments.js";
import { buildCustomDomainRecords } from "./custom-domains.js";
import {
  DomainRegistrationError,
  MAX_REGISTRATION_ATTEMPTS,
  buildSearchResults,
  isUnsupportedTld,
  normalizeDomainQuery,
  planSearch,
  processDomainWork,
  registrantFromProfile,
  splitSaleDomain,
} from "./domain-registration-core.js";

export { DomainRegistrationError, RegistrarError };

/** Registrar yoksa (env eksik, INTERNAL modu) null; panel satın almayı gizler. */
export const activeRegistrar = () => (internalMode() ? null : getRegistrar());

const TLD_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN_DB_CODES = new Set([
  "DOMAIN_NOT_SOLD", "DOMAIN_REGISTRATION_EXISTS", "DOMAIN_INVALID",
  "DOMAIN_REGISTRATION_NOT_RETRYABLE", "ADMIN_REQUIRED",
]);

/** Veritabanı fonksiyonlarının fırlattığı sözleşme kodlarını tanınır hataya çevirir. */
function mapDbError(error) {
  const code = String(error?.message ?? "");
  if (KNOWN_DB_CODES.has(code)) return new DomainRegistrationError(code);
  return error;
}

const requireRegistrar = () => {
  const registrar = activeRegistrar();
  if (!registrar) throw new DomainRegistrationError("DOMAIN_REGISTRAR_UNAVAILABLE", "Alan adı kaydı şu anda kullanılamıyor");
  return registrar;
};

async function resolveCurrency(userId, requested) {
  if (requested !== undefined && requested !== null && requested !== "") {
    const currency = String(requested).toUpperCase();
    if (!BILLING_CURRENCIES.has(currency)) throw new DomainRegistrationError("INVALID_CURRENCY", "Desteklenmeyen para birimi");
    return currency;
  }
  const [row] = await withUser(userId, (tx) => tx`SELECT country FROM users`);
  return currencyForCountry(row?.country);
}

const loadPrices = (userId, currency) => withUser(userId, (tx) => tx`
  SELECT tld, currency, register_price, renew_price
  FROM domain_tld_prices WHERE currency = ${currency} AND active
  ORDER BY tld
`);

/** GET /domains/registrar */
export async function registrarOverview(userId, requestedCurrency) {
  const currency = await resolveCurrency(userId, requestedCurrency);
  const available = Boolean(activeRegistrar());
  const prices = available ? await loadPrices(userId, currency) : [];
  return {
    available,
    currency,
    taxRate: TAX_RATE,
    tlds: prices
      .filter((row) => !isUnsupportedTld(row.tld))
      .map((row) => ({ tld: row.tld, registerPrice: Number(row.register_price), renewPrice: Number(row.renew_price) })),
  };
}

/** GET /domains/search */
export async function searchDomains(userId, query, requestedCurrency) {
  const registrar = requireRegistrar();
  const currency = await resolveCurrency(userId, requestedCurrency);
  const prices = await loadPrices(userId, currency);
  const plan = planSearch(query, prices);
  let availability = [];
  if (plan.names.length) {
    try {
      availability = await registrar.checkAvailability(plan.names);
    } catch (error) {
      if (error instanceof RegistrarError) {
        // Neden görünür olsun: kullanıcıya genel mesaj gider, günlüğe yalnız hata kodu ve HTTP durumu yazılır (kimlik/kişi verisi yok).
        console.error(`[domains] arama kayıt sağlayıcıda başarısız: ${error.code ?? "RegistrarError"}${error.status ? ` http=${error.status}` : ""}`);
        throw new DomainRegistrationError("DOMAIN_REGISTRAR_UNAVAILABLE", "Alan adı sorgusu şu anda yapılamıyor");
      }
      throw error;
    }
  }
  return { query: plan.query, results: buildSearchResults(plan, prices, availability, TAX_RATE) };
}

const registrationView = (row) => ({
  id: row.id,
  domain: row.domain,
  status: row.status,
  years: row.years,
  currency: String(row.currency).trim(),
  total: row.total === null || row.total === undefined ? null : Number(row.total),
  invoiceId: row.invoice_id,
  expiresAt: row.expires_at ?? null,
  deploymentId: row.deployment_id ?? null,
  asAccountDomain: row.as_account_domain ?? false,
  makeDefault: row.make_default ?? false,
  accountDomainId: row.account_domain_id ?? null,
  failureCode: row.failure_code ?? null,
  createdAt: row.created_at,
});

export async function listDomainRegistrations(userId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT r.*, i.total, a.id AS account_domain_id
    FROM domain_registrations r
    LEFT JOIN invoices i ON i.id = r.invoice_id
    LEFT JOIN account_domains a ON a.registration_id = r.id AND a.user_id = r.user_id
    ORDER BY r.created_at DESC
  `);
  return rows.map(registrationView);
}

/** POST /domains/registrations — tutar yalnız domain_tld_prices'tan gelir. */
export async function createDomainRegistration(userId, input, { legalAcceptance = null } = {}) {
  const registrar = requireRegistrar();

  const years = Number(input.years);
  if (!Number.isInteger(years) || years < 1 || years > 5) {
    throw new DomainRegistrationError("DOMAIN_INVALID", "Süre 1 ile 5 yıl arasında olmalı");
  }
  if (input.includeWww !== undefined && input.includeWww !== null && typeof input.includeWww !== "boolean") {
    throw new DomainRegistrationError("DOMAIN_INVALID", "includeWww true ya da false olmalı");
  }
  const parsed = normalizeDomainQuery(input.domain);
  if (parsed.kind !== "domain") throw new DomainRegistrationError("DOMAIN_INVALID", "Tam bir alan adı girin (ör. ornek.com)");
  if (input.currency === undefined || input.currency === null || input.currency === "") {
    throw new DomainRegistrationError("INVALID_CURRENCY", "Para birimi gerekli");
  }
  const currency = await resolveCurrency(userId, input.currency);

  const prices = await loadPrices(userId, currency);
  const split = splitSaleDomain(parsed.domain, prices);
  if (!split || isUnsupportedTld(split.tld)) throw new DomainRegistrationError("DOMAIN_NOT_SOLD", "Bu uzantı satışa açık değil");

  const profile = await getBillingProfile(userId);
  const { missing } = registrantFromProfile(profile);
  if (missing.length) {
    throw new DomainRegistrationError(
      "REGISTRANT_PROFILE_INCOMPLETE", "Alan adı kaydı için profil bilgileri eksik", { missingFields: missing },
    );
  }

  for (const [name, value] of [["asAccountDomain", input.asAccountDomain], ["makeDefault", input.makeDefault]]) {
    if (value !== undefined && value !== null && typeof value !== "boolean") {
      throw new DomainRegistrationError("DOMAIN_INVALID", `${name} true ya da false olmalı`);
    }
  }
  const asAccountDomain = input.asAccountDomain === true;
  if (asAccountDomain && input.deploymentId) {
    throw new DomainRegistrationError("DOMAIN_TARGET_CONFLICT", "Alan adı hem bir projeye hem hesap alan adı olarak bağlanamaz; yalnız birini seçin");
  }
  if (input.makeDefault === true && !asAccountDomain) {
    throw new DomainRegistrationError("DOMAIN_INVALID", "makeDefault yalnız asAccountDomain ile kullanılabilir");
  }
  let deploymentId = null;
  if (input.deploymentId) {
    if (!UUID.test(String(input.deploymentId))) throw new DomainRegistrationError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
    const deployment = await findDeployment(userId, String(input.deploymentId));
    if (!deployment) throw new DomainRegistrationError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
    // Panel yalnız özel alan adına uygun projeleri listeler; uygun olmayan hedefe para ödetilip
    // bağlama sessizce başarısız olmasın diye kayıt baştan reddedilir.
    const ineligible = customDomainIneligibility(deployment);
    if (ineligible) {
      const code = ineligible === "TRIAL" ? "CUSTOM_DOMAIN_TRIAL_FORBIDDEN"
        : ineligible === "FREE_PLAN" ? "CUSTOM_DOMAIN_FREE_FORBIDDEN" : "DOMAIN_TARGET_INELIGIBLE";
      throw new DomainRegistrationError(code, "Bu proje özel alan adına uygun değil");
    }
    deploymentId = deployment.id;
  }

  // Kayıt öncesi son uygunluk denetimi (fiyat tablosu zaten sunucuda).
  let availability;
  try {
    [availability] = await registrar.checkAvailability([parsed.domain]);
  } catch (error) {
    if (error instanceof RegistrarError) {
      throw new DomainRegistrationError("DOMAIN_REGISTRAR_UNAVAILABLE", "Alan adı sorgusu şu anda yapılamıyor");
    }
    throw error;
  }
  if (!availability?.available || availability.premium || availability.documentRequired) {
    throw new DomainRegistrationError("DOMAIN_NOT_AVAILABLE", "Alan adı alınamıyor");
  }

  try {
    return await withUser(userId, async (tx) => {
      const [created] = await tx`
        SELECT * FROM domain_registration_create(
          ${userId}, ${parsed.domain}, ${years}, ${currency}, ${deploymentId},
          ${input.includeWww ?? true}, ${TAX_RATE},
          ${`${parsed.domain} — alan adı kaydı (${years} yıl)`}
        )
      `;
      if (asAccountDomain) {
        await tx`SELECT domain_registration_set_account_intent(${created.out_registration_id}, ${input.makeDefault === true})`;
      }
      await recordLegalAcceptance(tx, userId, "SERVICE_PAID", legalAcceptance, null, {
        kind: "DOMAIN_REGISTRATION", domainRegistrationId: created.out_registration_id, years, currency,
      });
      const [row] = await tx`
        SELECT r.*, i.total, NULL::uuid AS account_domain_id FROM domain_registrations r
        LEFT JOIN invoices i ON i.id = r.invoice_id
        WHERE r.id = ${created.out_registration_id}
      `;
      return { registration: registrationView(row), invoiceId: created.out_invoice_id };
    });
  } catch (error) {
    throw mapDbError(error);
  }
}

// ------------------------------------------------------------------ yönetici ----

function validPrice(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 1_000_000) {
    throw new DomainRegistrationError("DOMAIN_INVALID", "Fiyat 0'dan büyük, geçerli bir sayı olmalı");
  }
  return Math.round(number * 100) / 100;
}

export async function adminSetDomainPrice(adminId, tldInput, body) {
  const tld = String(tldInput ?? "").trim().toLowerCase().replace(/^\./, "");
  if (!TLD_PATTERN.test(tld)) throw new DomainRegistrationError("DOMAIN_INVALID", "Geçersiz uzantı");
  const currency = String(body?.currency ?? "").toUpperCase();
  if (!BILLING_CURRENCIES.has(currency)) throw new DomainRegistrationError("INVALID_CURRENCY", "Desteklenmeyen para birimi");
  if (body?.active !== undefined && typeof body.active !== "boolean") {
    throw new DomainRegistrationError("DOMAIN_INVALID", "active true ya da false olmalı");
  }
  try {
    const [row] = await sql`
      SELECT * FROM admin_set_domain_price(
        ${adminId}, ${tld}, ${currency}, ${validPrice(body?.registerPrice)}, ${validPrice(body?.renewPrice)},
        ${body?.active ?? true}
      )
    `;
    return priceView(row);
  } catch (error) {
    throw mapDbError(error);
  }
}

const priceView = (row) => ({
  tld: row.tld,
  currency: String(row.currency).trim(),
  registerPrice: Number(row.register_price),
  renewPrice: Number(row.renew_price),
  active: row.active,
  updatedAt: row.updated_at,
});

/**
 * Satış fiyatları + (yalnız yönetici) registrar maliyeti. Maliyet canlı
 * okunur; registrar yoksa/erişilemezse `costs` null döner, liste yine gelir.
 */
export async function adminListDomainPrices(adminId) {
  const rows = await sql`SELECT * FROM admin_list_domain_prices(${adminId})`.catch((error) => { throw mapDbError(error); });
  const registrar = activeRegistrar();
  let costs = null;
  let registrarError = null;
  if (registrar) {
    try {
      const wanted = new Set(rows.map((row) => row.tld));
      const tlds = await registrar.listTlds();
      costs = tlds
        .filter((entry) => entry.saleAllowed && (wanted.size === 0 || wanted.has(entry.tld)))
        .map((entry) => ({
          tld: entry.tld,
          minYears: entry.minYears,
          maxYears: entry.maxYears,
          requiresDocument: entry.requiresDocument,
          register: entry.costs.register,
          renew: entry.costs.renew,
        }));
    } catch (error) {
      registrarError = error instanceof RegistrarError ? error.code : "REGISTRAR_ERROR";
    }
  }
  return { prices: rows.map(priceView), registrarAvailable: Boolean(registrar), costs, registrarError };
}

export async function adminListDomainRegistrations(adminId, { status, limit } = {}) {
  const rows = await sql`
    SELECT * FROM admin_list_domain_registrations(${adminId}, ${Number(limit) || 100}, ${status ?? null})
  `.catch((error) => { throw mapDbError(error); });
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    userEmail: row.user_email,
    domain: row.domain,
    status: row.status,
    years: row.years,
    currency: String(row.currency).trim(),
    registerPrice: Number(row.register_price),
    total: row.total === null ? null : Number(row.total),
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    invoiceStatus: row.invoice_status,
    deploymentId: row.deployment_id,
    registrarRef: row.registrar_ref,
    expiresAt: row.expires_at,
    attempts: row.attempts,
    failureCode: row.failure_code,
    boundAt: row.bound_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export async function adminRetryDomainRegistration(adminId, id) {
  if (!UUID.test(String(id))) throw new DomainRegistrationError("DOMAIN_REGISTRATION_NOT_RETRYABLE", "Kayıt bulunamadı");
  try {
    const [row] = await sql`SELECT * FROM admin_retry_domain_registration(${adminId}, ${id})`;
    return { id: row.id, domain: row.domain, status: row.status };
  } catch (error) {
    throw mapDbError(error);
  }
}

// -------------------------------------------------------------- faturalama döngüsü ----

const dbStore = {
  async cancelUnpaid() {
    const [{ n }] = await sql`SELECT domain_registration_cancel_unpaid() AS n`;
    return n;
  },
  async markExpired() {
    const [{ n }] = await sql`SELECT domain_registration_mark_expired() AS n`;
    return n;
  },
  async claim({ limit, maxAttempts, leaseSeconds }) {
    const rows = await sql`SELECT * FROM domain_registration_claim(${limit}, ${maxAttempts}, ${leaseSeconds})`;
    return rows.map((row) => ({
      id: row.reg_id, userId: row.reg_user_id, domain: row.reg_domain, years: row.reg_years,
      deploymentId: row.reg_deployment_id, includeWww: row.reg_include_www, attempts: row.reg_attempts,
    }));
  },
  async complete(id, registrarName, ref, expiresAt) {
    const [{ ok }] = await sql`
      SELECT domain_registration_complete(${id}, ${registrarName}, ${ref}, ${expiresAt}) AS ok
    `;
    return ok;
  },
  async fail(id, code, retryInSeconds, maxAttempts) {
    const [{ status }] = await sql`
      SELECT domain_registration_fail(${id}, ${code}, ${retryInSeconds}, ${maxAttempts}) AS status
    `;
    return status;
  },
  async bindClaim({ limit, maxAttempts, leaseSeconds }) {
    const rows = await sql`SELECT * FROM domain_registration_bind_claim(${limit}, ${maxAttempts}, ${leaseSeconds})`;
    return rows.map((row) => ({
      id: row.reg_id, userId: row.reg_user_id, domain: row.reg_domain,
      deploymentId: row.reg_deployment_id, includeWww: row.reg_include_www, bindAttempts: row.reg_bind_attempts,
    }));
  },
  async accountClaim({ limit, maxAttempts, leaseSeconds }) {
    const rows = await sql`SELECT * FROM domain_registration_account_claim(${limit}, ${maxAttempts}, ${leaseSeconds})`;
    return rows.map((row) => ({
      id: row.reg_id, userId: row.reg_user_id, domain: row.reg_domain,
      makeDefault: row.reg_make_default, bindAttempts: row.reg_bind_attempts,
    }));
  },
  async bindResult(id, bound, retryInSeconds) {
    await sql`SELECT domain_registration_bind_result(${id}, ${bound}, ${retryInSeconds})`;
  },
};

/** Apex A/AAAA + (www) CNAME kayıtları; sahiplik kanıtlı olduğundan TXT yok. */
async function buildDnsRecords(row) {
  const deployment = await findDeployment(row.userId, row.deploymentId);
  if (!deployment?.domain) return [];
  const records = await buildCustomDomainRecords({
    domain: row.domain, includeWww: row.includeWww, managedDomain: deployment.domain,
  });
  return records.filter((record) => record.purpose === "ROUTING");
}

/**
 * Faturalama döngüsünden çağrılır: ödenmiş siparişleri kaydeder, vadesi geçen
 * ödenmemişleri iptal eder, hazır alan adlarını projeye bağlar. Hata
 * fırlatmaz (döngünün geri kalanını durdurmaz).
 */
export async function processPaidDomainRegistrations({ registrar = activeRegistrar(), store = dbStore } = {}) {
  try {
    return await processDomainWork({
      store,
      registrar,
      loadRegistrant: async (userId) => {
        const { registrant, missing } = registrantFromProfile(await getBillingProfile(userId));
        if (!registrant) {
          throw new DomainRegistrationError("REGISTRANT_PROFILE_INCOMPLETE", "Profil eksik", { missingFields: missing });
        }
        return registrant;
      },
      buildDnsRecords,
      setCustomDomain,
      setupAccountDomain: async (row) => {
        const { setupRegisteredAccountDomain } = await import("./account-domains.js");
        return setupRegisteredAccountDomain(row.userId, row.domain, { registrationId: row.id, makeDefault: row.makeDefault });
      },
      log: (message) => console.warn(message),
    });
  } catch (error) {
    console.error(`[domains] alan adı adımı başarısız: ${error?.code ?? error?.name ?? "hata"}`);
    return { cancelled: 0, claimed: 0, registered: 0, failed: 0, retrying: 0, bound: 0, expired: 0, error: true };
  }
}

export { MAX_REGISTRATION_ATTEMPTS };

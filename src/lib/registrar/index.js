import { createDnaRegistrar } from "./dna.js";
export { RegistrarError } from "./errors.js";

/**
 * Registrar bağdaştırıcı arayüzü. Başka bir sağlayıcı eklemek için bu
 * sözleşmeyi uygulayan bir fabrika yazılıp aşağıdaki tabloya eklenir.
 *
 *   name: string
 *   supportsDns: boolean
 *   checkAvailability(domains: string[]) ->
 *       [{ domain, available, premium, documentRequired, reason }]
 *   listTlds() -> [{ tld, saleAllowed, minYears, maxYears, requiresDocument,
 *                    privacyAvailable, costs: { register: {currency, amount}|null,
 *                                               renew: {currency, amount}|null } }]
 *   getDomain(domain) -> null | { domain, status, active, expiresAt: Date|null, nameServers: string[], ref }
 *   register({ domain, years, registrant, nameServers?, privacy? }) -> { ref, expiresAt: Date|null, status }
 *   setDnsRecords(domain, records: [{ type, name, value }]) -> void   (yalnız supportsDns)
 *
 * Hatalar RegistrarError ile gelir; `retryable` zamanla düzelebilecekleri
 * (ağ, zaman aşımı, 5xx, 429) ayırır. Kimlik bilgisi ve kişi verisi günlüğe
 * ve hata mesajlarına yazılmaz.
 */
const FACTORIES = { dna: createDnaRegistrar };

/** Ortam eksikse (ya da sağlayıcı bilinmiyorsa) null: panel satın almayı gizler. */
export function getRegistrar(env = process.env, fetchImpl = globalThis.fetch) {
  const name = String(env.DOMAIN_REGISTRAR || "").trim().toLowerCase();
  const factory = FACTORIES[name];
  if (!factory) return null;
  return factory(env, fetchImpl);
}

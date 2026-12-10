/**
 * Coolify <-> veri tabanı kayması: insanlar uygulamayı doğrudan Coolify arayüzünde değiştirir, panel ise
 * `deployments` sütunlarını gösterir. Burada yalnız SAF türetme vardır (G/Ç yok); yazma ve zamanlama
 * deployments.js içindeki `syncApplicationMetadata` / `reconcileDeploymentDrift` işidir.
 * Kural: alan adları için Coolify kazanır. Tablo: docs/ops/COOLIFY_DRIFT_AUDIT.md.
 */
import { applicationMetadata } from "./coolify.js";
import { internalPublicBaseDomain } from "./internal-public-exposure.js";
import { internalAppBaseDomain } from "./internal-app-host.js";

/** `enable()` önce veri tabanını, sonra Coolify'ı yazar; bu süre içinde yeni açılmış kaydı silmeyiz. */
export const PUBLIC_EXPOSURE_GRACE_MS = 2 * 60_000;

const hostOf = (url) => {
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
};
const underBase = (host, base) => Boolean(host && base && host.endsWith(`.${base}`));

/**
 * Internal: bir ana bilgisayar adı dış ağ adresi mi. Dış taban altındaysa evet; yalnız iç taban dış tabanın katı
 * alt alanıysa ve adres onun altındaysa hayır. İki taban aynıysa adres herkese açıktır.
 */
export function isInternalPublicHost(host, env = process.env) {
  const publicBase = internalPublicBaseDomain(env);
  const internalBase = internalAppBaseDomain(env);
  // İç taban dış tabanın KATI alt alanıysa (ör. lan.ea.acme.example) onun altı iç sayılır. İki taban AYNIYSA
  // (iki taban da herkese açık joker DNS ise) bu adres gerçekten internetten erişilir: dış sayılır.
  const internalIsStrictSub = Boolean(internalBase && internalBase !== publicBase && underBase(internalBase, publicBase));
  return underBase(host, publicBase) && !(internalIsStrictSub && underBase(host, internalBase));
}

/**
 * Coolify uygulamasındaki `fqdn` listesinden panel alanlarını türetir.
 *  - `domains`: geçerli http(s) adreslerin tümü (sondaki "/" atılmış).
 *  - `domain`: iç/birincil adres. Internal'da dış ağ adresleri ATLANIR (iç adres hep ilk sıradadır), yoksa undefined.
 *    Üretimde ilk geçerli adres (mevcut davranış).
 *  - `publicDomain`: yalnız Internal kipinde; dış tabanın altındaki ilk ana bilgisayar adı ya da null. Üretimde undefined
 *    ("bu alanı yönetme").
 *  - `customDomain`/`customDomainWww`: yalnız üretimde ve panelde özel alan adı yokken; yönetilen adresten farklı ilk
 *    ana bilgisayar (`normalizeHost` ile normalleştirilir). Internal'da özel alan adı özelliği yoktur: hep null.
 * PRIVATE uygulama Coolify'da alan adı taşımaz; panelin ayrılmış adresi korunur (hiçbir alan türetilmez).
 */
export function deriveFqdnState(application, { internal = false, env = process.env, currentDomain = null, hasCustomDomain = false, exposure = "PUBLIC", normalizeHost = (host) => host } = {}) {
  if (exposure === "PRIVATE") {
    return { domains: [], domain: undefined, publicDomain: undefined, customDomain: null, customDomainWww: true };
  }
  const { domain: firstDomain, domains = [] } = applicationMetadata(application);

  if (internal) {
    const internal = domains.filter((url) => !isInternalPublicHost(hostOf(url), env));
    const publicUrl = domains.find((url) => isInternalPublicHost(hostOf(url), env));
    return {
      domains,
      domain: internal[0],
      publicDomain: publicUrl ? hostOf(publicUrl) : null,
      customDomain: null,
      customDomainWww: true,
    };
  }

  let customDomain = null;
  let customDomainWww = true;
  if (!hasCustomDomain && currentDomain && domains.length) {
    const managedHost = hostOf(currentDomain);
    const candidate = managedHost && domains.find((url) => {
      const host = hostOf(url);
      return host && host !== managedHost && host !== `www.${managedHost}`;
    });
    if (candidate) {
      customDomain = normalizeHost(hostOf(candidate));
      customDomainWww = domains.some((url) => hostOf(url) === `www.${customDomain}`);
    }
  }
  return { domains, domain: firstDomain, publicDomain: undefined, customDomain, customDomainWww };
}

/**
 * Internal `public_domain` farkı: null = değişiklik yok; aksi halde { set: host } ya da { clear: true }.
 * Yeni açılmış kaydı (grace süresi) silmez; yazma yarışını (DB önce, Coolify sonra) önler.
 */
export function publicDomainChange(deployment, publicDomain, { now = Date.now(), graceMs = PUBLIC_EXPOSURE_GRACE_MS } = {}) {
  if (publicDomain === undefined) return null;
  const current = deployment?.public_domain ? String(deployment.public_domain).toLowerCase() : null;
  if (publicDomain === current) return null;
  if (publicDomain) return { set: publicDomain };
  const exposedAt = deployment?.public_exposed_at ? new Date(deployment.public_exposed_at).getTime() : 0;
  if (exposedAt && now - exposedAt < graceMs) return null;
  return { clear: true };
}

/**
 * Internal'da özel alan adı özelliği yoktur. Eski keşif kodu Coolify'daki iç/dış adreslerden birini yanlışlıkla
 * `custom_domain` yazmış olabilir: kayıt Coolify'daki bir adresin host'uyla birebir aynıysa temizlenir.
 */
export function internalStaleCustomDomain(deployment, state) {
  const custom = String(deployment?.custom_domain || "").trim().toLowerCase();
  return Boolean(custom) && (state?.domains ?? []).some((url) => hostOf(url) === custom);
}

import { isLikelyApex } from "./custom-domains.js";

const NO_RECORD = new Set(["ENOTFOUND", "ENODATA"]);

/**
 * `www.<alan>` için A/AAAA/CNAME kaydı yoksa true, kayıt varsa false.
 * Geçici/belirsiz DNS hatasında (SERVFAIL, zaman aşımı) null döner: o satıra dokunulmaz.
 */
export async function wwwHasNoDns(domain, resolver) {
  const host = `www.${domain}`;
  let unknown = false;
  for (const method of ["resolve4", "resolve6", "resolveCname"]) {
    try {
      const values = await resolver[method](host);
      if (Array.isArray(values) && values.length) return false;
    } catch (error) {
      if (!NO_RECORD.has(error?.code)) unknown = true;
    }
  }
  return unknown ? null : true;
}

/**
 * Eski satırlardan `www` değişkenini kaldırılacakları seçer: alt alan adı (apex değil), custom_domain_www
 * açık ve www adı DNS'te yok. Apex alan adlarına ve www'i çözülenlere asla dokunmaz.
 */
export async function selectLegacyWwwFixes(rows, resolver) {
  const selected = [];
  for (const row of rows) {
    if (!row.custom_domain || row.custom_domain_www === false) continue;
    if (isLikelyApex(row.custom_domain)) continue;
    if (await wwwHasNoDns(row.custom_domain, resolver) === true) selected.push(row);
  }
  return selected;
}

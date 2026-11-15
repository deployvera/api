const TURKEY_NAMES = new Set(["tr", "turkey", "turkiye", "türkiye"]);

export function isTurkeyCountry(value) {
  return TURKEY_NAMES.has(String(value || "").trim().toLocaleLowerCase("tr-TR"));
}

export function currencyForCountry(value) {
  return isTurkeyCountry(value) ? "TRY" : "USD";
}

export function normalizeIdentityDocument(value) {
  const normalized = String(value || "").trim().toUpperCase().replace(/[\s-]+/g, "");
  return /^[A-Z0-9]{4,30}$/.test(normalized) ? normalized : null;
}

export const BILLING_CURRENCIES = new Set(["TRY", "USD", "EUR"]);

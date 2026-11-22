const TURKEY_NAMES = new Set(["tr", "turkey", "turkiye", "türkiye"]);

export function isTurkeyCountry(value) {
  return TURKEY_NAMES.has(String(value || "").trim().toLocaleLowerCase("tr-TR"));
}

export function currencyForCountry(value) {
  return isTurkeyCountry(value) ? "TRY" : "USD";
}

/**
 * "Yabancı sipariş": ödeme Paddle (USD/EUR, merchant of record) üzerinden
 * yapılır ve alıcı Türkiye dışındadır; bu durumda vergi/fatura bilgisini
 * Paddle kendi ödeme ekranında toplar. Türkiye (ülke TR veya TRY/iyzico
 * yolu) yasal e-fatura gereği katı profil kurallarında kalır.
 *
 * Ülke: profil ülkesi, yoksa kayıt ülkesi (users.signup_country_code).
 * Para birimi verilmemişse sunucunun siparişte kullandığı varsayılan
 * (currencyForCountry) uygulanır. Ülke bilinmiyorsa belirsizlik katı
 * kural lehine çözülür (false).
 */
export function isForeignPaddleOrder({ country, signupCountryCode, currency } = {}) {
  const effectiveCountry = String(country || "").trim() || String(signupCountryCode || "").trim();
  if (!effectiveCountry || isTurkeyCountry(effectiveCountry)) return false;
  const code = String(currency || "").trim().toUpperCase() || currencyForCountry(effectiveCountry);
  return code === "USD" || code === "EUR";
}

export function normalizeIdentityDocument(value) {
  const normalized = String(value || "").trim().toUpperCase().replace(/[\s-]+/g, "");
  return /^[A-Z0-9]{4,30}$/.test(normalized) ? normalized : null;
}

export const BILLING_CURRENCIES = new Set(["TRY", "USD", "EUR"]);

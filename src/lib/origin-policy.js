const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Tarayıcı Origin denetimi. Origin taşımayan sunucu-sunucu webhook'ları
 * etkilenmez; Iyzico'nun kullanıcı tarayıcısından gelen dar callback yolu
 * ise sağlayıcı doğrulamasına bırakılır.
 */
export function shouldRejectBrowserOrigin({ origin, method, path, allowed }) {
  if (!origin || allowed) return false;
  const normalizedMethod = String(method || "GET").toUpperCase();
  if (
    normalizedMethod === "POST" &&
    path === "/api/payments/iyzico/callback"
  ) return false;
  return normalizedMethod === "OPTIONS" || UNSAFE_METHODS.has(normalizedMethod);
}

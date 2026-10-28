const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Explicit developer access; this does not allow arbitrary private-network sites. */
export function isLocalDevelopmentOrigin(origin) {
  try {
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      url.origin === origin;
  } catch { return false; }
}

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

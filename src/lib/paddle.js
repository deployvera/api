import crypto from "node:crypto";

const LIVE_API_BASE = "https://api.paddle.com";
const SANDBOX_API_BASE = "https://sandbox-api.paddle.com";
const DEFAULT_MAX_SIGNATURE_AGE_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 15_000;

export class PaddleError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = "PaddleError";
    this.code = code;
    this.detail = detail;
  }
}

export class PaddleWebhookAuthError extends PaddleError {
  constructor(code = "PADDLE_SIGNATURE_INVALID", message = "Paddle webhook signature verification failed") {
    super(code, message);
    this.name = "PaddleWebhookAuthError";
  }
}

/**
 * Paddle ortamını belirler. Sessizce varsayılan seçilmez: tanımsızsa ya da
 * 'live'/'sandbox' dışında bir değer taşıyorsa açıkça hata fırlatır.
 */
export function paddleEnvironment(env = process.env) {
  const raw = String(env.PADDLE_ENV ?? "").trim().toLowerCase();
  if (raw === "live" || raw === "production") return "live";
  if (raw === "sandbox") return "sandbox";
  throw new PaddleError(
    "PADDLE_ENV_INVALID",
    "PADDLE_ENV açıkça 'live' veya 'sandbox' olarak ayarlanmalıdır",
  );
}

export function paddleApiBaseUrl(env = process.env) {
  return paddleEnvironment(env) === "live" ? LIVE_API_BASE : SANDBOX_API_BASE;
}

export function isPaddleEnabled(env = process.env) {
  return String(env.PADDLE_ENABLED ?? "").trim().toLowerCase() === "true";
}

export function isPaddleConfigured(env = process.env) {
  if (!isPaddleEnabled(env)) return false;
  try {
    paddleEnvironment(env);
  } catch {
    return false;
  }
  return Boolean(
    String(env.PADDLE_API_KEY ?? "").trim()
    && String(env.PADDLE_CLIENT_TOKEN ?? "").trim(),
  );
}

/**
 * Env tabanlı fiyat/ürün eşleme haritasını çözer (DB'deki plans sütunlarının
 * üstüne yazabilir veya boşları tamamlar).
 * Örnek JSON: {"container-basic":{"productId":"pro_...","monthlyPriceId":"pri_...","yearlyPriceId":"pri_..."}}
 */
export function envPaddlePriceMap(env = process.env) {
  const map = {};
  const rawJson = String(env.PADDLE_PRICE_MAP_JSON ?? "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [planId, entry] of Object.entries(parsed)) {
          if (!entry || typeof entry !== "object") continue;
          map[planId] = {
            productId: typeof entry.productId === "string" ? entry.productId.trim() : null,
            monthlyPriceId: typeof entry.monthlyPriceId === "string" ? entry.monthlyPriceId.trim() : null,
            yearlyPriceId: typeof entry.yearlyPriceId === "string" ? entry.yearlyPriceId.trim() : null,
          };
        }
      }
    } catch {
      throw new PaddleError("PADDLE_CONFIG_INVALID", "PADDLE_PRICE_MAP_JSON geçerli JSON değil");
    }
  }
  const aliases = [
    ["container-basic", "PADDLE_PRICE_BASIC"],
    ["container-basic", "PADDLE_PRICE_STARTER"],
    ["container-standard", "PADDLE_PRICE_STANDARD"],
    ["container-pro", "PADDLE_PRICE_PRO"],
  ];
  for (const [planId, prefix] of aliases) {
    const productId = String(env[`${prefix}_PRODUCT_ID`] ?? "").trim() || null;
    const monthlyPriceId = String(env[`${prefix}_MONTHLY_ID`] ?? "").trim() || null;
    const yearlyPriceId = String(env[`${prefix}_YEARLY_ID`] ?? "").trim() || null;
    if (productId || monthlyPriceId || yearlyPriceId) {
      map[planId] = {
        productId: productId ?? map[planId]?.productId ?? null,
        monthlyPriceId: monthlyPriceId ?? map[planId]?.monthlyPriceId ?? null,
        yearlyPriceId: yearlyPriceId ?? map[planId]?.yearlyPriceId ?? null,
      };
    }
  }
  return map;
}

/**
 * Paddle-Signature başlığını ham gövde üzerinde HMAC-SHA256 ile doğrular.
 * Biçim: "ts=1671552777;h1=eb4dd0be..."
 */
export function verifyWebhookSignature(
  rawBody,
  secret,
  signatureHeader,
  { maxAgeSeconds = DEFAULT_MAX_SIGNATURE_AGE_SECONDS, nowSeconds = Math.floor(Date.now() / 1000) } = {},
) {
  if (!secret || typeof secret !== "string") {
    throw new PaddleWebhookAuthError("PADDLE_WEBHOOK_SECRET_MISSING", "Webhook gizli anahtarı tanımlı değil");
  }
  if (typeof signatureHeader !== "string" || !signatureHeader.trim()) {
    throw new PaddleWebhookAuthError("PADDLE_SIGNATURE_MISSING", "Paddle-Signature başlığı eksik");
  }
  const rawText = Buffer.isBuffer(rawBody)
    ? rawBody.toString("utf8")
    : typeof rawBody === "string"
      ? rawBody
      : null;
  if (rawText === null) {
    throw new PaddleWebhookAuthError("PADDLE_RAW_BODY_REQUIRED", "Ham webhook gövdesi gerekli");
  }

  let ts = null;
  const hashes = [];
  for (const part of signatureHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === "ts") ts = value;
    else if (key === "h1" && /^[a-f0-9]{64}$/i.test(value)) hashes.push(value.toLowerCase());
  }

  const tsNum = Number(ts);
  if (!ts || !/^\d+$/.test(ts) || !Number.isFinite(tsNum) || hashes.length === 0) {
    throw new PaddleWebhookAuthError("PADDLE_SIGNATURE_MALFORMED", "Paddle-Signature biçimi geçersiz");
  }
  if (Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0 && Math.abs(nowSeconds - tsNum) > maxAgeSeconds) {
    throw new PaddleWebhookAuthError("PADDLE_SIGNATURE_EXPIRED", "Paddle webhook zaman damgası geçersiz");
  }

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(`${ts}:${rawText}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  const matched = hashes.some((candidate) => {
    const candidateBuf = Buffer.from(candidate, "hex");
    return candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf);
  });
  if (!matched) {
    throw new PaddleWebhookAuthError("PADDLE_SIGNATURE_INVALID", "Paddle webhook imzası doğrulanamadı");
  }
  return true;
}

/**
 * En düşük para birimi stringini ("1000" USD -> 10.00) ondalıklı sayıya çevirir.
 * JPY/KRW gibi sıfır ondalıklı birimler desteklenir.
 */
const ZERO_DECIMAL_CURRENCIES = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);

export function amountFromLowestDenomination(rawAmount, currencyCode = "USD") {
  if (rawAmount === null || rawAmount === undefined || rawAmount === "") return 0;
  const num = Number(rawAmount);
  if (!Number.isFinite(num)) return 0;
  const code = String(currencyCode || "USD").toUpperCase();
  const divisor = ZERO_DECIMAL_CURRENCIES.has(code) ? 1 : 100;
  return Math.round((num / divisor) * 100) / 100;
}

async function paddleRequest(path, { method = "GET", body, env = process.env, fetchImpl = fetch, raw = false } = {}) {
  const apiKey = String(env.PADDLE_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new PaddleError("PADDLE_NOT_CONFIGURED", "PADDLE_API_KEY tanımlı değil");
  }
  const baseUrl = paddleApiBaseUrl(env);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Paddle-Version": "1",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (!response.ok) {
      throw new PaddleError(
        payload?.error?.code || "PADDLE_API_ERROR",
        payload?.error?.detail || `Paddle API HTTP ${response.status}`,
        { status: response.status, code: payload?.error?.code },
      );
    }
    return raw ? payload : (payload?.data ?? payload);
  } catch (error) {
    if (error instanceof PaddleError) throw error;
    throw new PaddleError("PADDLE_UNAVAILABLE", error?.message || "Paddle API erişilemiyor");
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Paddle liste uçlarını id sırasıyla sayfalar (en çok `maxPages` sayfa). Her sayfa için `onPage(kayıtlar)` çağrılır;
 * `after` imleci son kaydın id'sidir, `meta.pagination.has_more` bitişi söyler.
 */
async function paginatePaddle(path, filters, onPage, { env = process.env, fetchImpl = fetch, perPage = 200, maxPages = 50 } = {}) {
  let after = null;
  let total = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({ ...filters, per_page: String(perPage), order_by: "id[ASC]" });
    if (after) query.set("after", after);
    const payload = await paddleRequest(`${path}?${query}`, { env, fetchImpl, raw: true });
    const data = Array.isArray(payload?.data) ? payload.data : [];
    if (data.length) { await onPage(data); total += data.length; }
    after = data.length ? data[data.length - 1]?.id ?? null : null;
    if (!payload?.meta?.pagination?.has_more || !after) break;
  }
  return total;
}

/** Tamamlanan Paddle işlemleri. */
export const listCompletedTransactions = (onPage, options = {}) => paginatePaddle("/transactions", { status: "completed" }, onPage, options);

/** Tüm Paddle iadeleri/düzeltmeleri (bekleyen, onaylı, reddedilen). */
export const listAdjustments = (onPage, options = {}) => paginatePaddle("/adjustments", {}, onPage, options);

/**
 * Tamamlanmış bir işlemin tamamı için iade talebi açar. Canlı hesapta Paddle çoğu iadeyi `pending_approval` ile açar ve
 * kendisi onaylar; kesinleşme webhook ya da senkronla gelir. Yinelenen talebi Paddle reddeder.
 */
export async function createFullRefund(transactionId, reason, options = {}) {
  const id = String(transactionId || "").trim();
  if (!/^txn_[a-z0-9]+$/.test(id)) throw new PaddleError("PADDLE_TRANSACTION_REQUIRED", "Paddle işlem kimliği gerekli");
  const text = String(reason || "").trim().slice(0, 500) || "Müşteri talebi";
  return paddleRequest("/adjustments", {
    ...options,
    method: "POST",
    body: { action: "refund", type: "full", transaction_id: id, reason: text },
  });
}

/**
 * Aboneliği Paddle'da iptal eder. Varsayılan `next_billing_period`: dönem sonuna kadar erişim sürer, sonra yenilenmez
 * (Paddle `scheduled_change: {action: "cancel", effective_at}` döndürür). Paddle'da açık kalan abonelik kartı çekmeye devam eder.
 */
export async function cancelSubscription(subscriptionId, { effectiveFrom = "next_billing_period", ...options } = {}) {
  const id = String(subscriptionId || "").trim();
  if (!/^sub_[a-z0-9]+$/.test(id)) throw new PaddleError("PADDLE_SUBSCRIPTION_REQUIRED", "Paddle abonelik kimliği gerekli");
  if (!["next_billing_period", "immediately"].includes(effectiveFrom)) throw new PaddleError("PADDLE_CANCEL_INVALID", "Geçersiz iptal zamanı");
  return paddleRequest(`/subscriptions/${id}/cancel`, { ...options, method: "POST", body: { effective_from: effectiveFrom } });
}

/**
 * Yalnız API ile uygulanabilen (ödeme sayfasında kodla girilemeyen) yüzdelik indirim oluşturur.
 * `recur` + `maximum_recurring_intervals`: indirim kaç fatura döneminde geçerli olacak.
 */
export async function createDiscount({ description, percent, intervals, enabledForCheckout = false }, options = {}) {
  const amount = Number(percent);
  if (!Number.isFinite(amount) || amount <= 0 || amount >= 100) throw new PaddleError("PADDLE_DISCOUNT_INVALID", "Geçersiz indirim yüzdesi");
  const periods = Number(intervals);
  if (!Number.isInteger(periods) || periods < 1) throw new PaddleError("PADDLE_DISCOUNT_INVALID", "Geçersiz indirim dönemi");
  return paddleRequest("/discounts", {
    ...options,
    method: "POST",
    body: {
      description: String(description || "İndirim").slice(0, 500),
      type: "percentage",
      amount: String(amount),
      enabled_for_checkout: enabledForCheckout === true,
      recur: true,
      maximum_recurring_intervals: periods,
    },
  });
}

/** Mevcut aboneliğe indirimi bir SONRAKİ fatura döneminden başlayarak uygular (bu dönemin ücreti değişmez). */
export async function applySubscriptionDiscount(subscriptionId, discountId, options = {}) {
  const sub = String(subscriptionId || "").trim();
  if (!/^sub_[a-z0-9]+$/.test(sub)) throw new PaddleError("PADDLE_SUBSCRIPTION_REQUIRED", "Paddle abonelik kimliği gerekli");
  const discount = String(discountId || "").trim();
  if (!/^dsc_[a-z0-9]+$/.test(discount)) throw new PaddleError("PADDLE_DISCOUNT_REQUIRED", "Paddle indirim kimliği gerekli");
  return paddleRequest(`/subscriptions/${sub}`, {
    ...options,
    method: "PATCH",
    body: { discount: { id: discount, effective_from: "next_billing_period" } },
  });
}

export async function getDiscount(discountId, options = {}) {
  const id = String(discountId || "").trim();
  if (!id) throw new PaddleError("PADDLE_DISCOUNT_REQUIRED", "Paddle indirim kimliği gerekli");
  return paddleRequest(`/discounts/${encodeURIComponent(id)}`, options);
}

export async function createCustomerPortalSession(customerId, subscriptionIds = [], options = {}) {
  const id = String(customerId || "").trim();
  if (!id) throw new PaddleError("PADDLE_CUSTOMER_REQUIRED", "Paddle müşteri kimliği gerekli");
  const ids = Array.isArray(subscriptionIds) ? subscriptionIds.filter((v) => typeof v === "string" && v.trim()) : [];
  const data = await paddleRequest(`/customers/${encodeURIComponent(id)}/portal-sessions`, {
    method: "POST",
    body: ids.length > 0 ? { subscription_ids: ids } : {},
    ...options,
  });
  const url = data?.urls?.general?.overview || null;
  if (!url) throw new PaddleError("PADDLE_PORTAL_UNAVAILABLE", "Müşteri portalı bağlantısı oluşturulamadı");
  return { id: data?.id || null, url };
}

const MAX_INVOICE_PDF_BYTES = 10 * 1024 * 1024;

function pdfFilenameFromUrl(rawUrl, transactionId) {
  try {
    const pathname = new URL(rawUrl).pathname;
    const base = pathname.split("/").pop() || "";
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "");
    if (cleaned.toLowerCase().endsWith(".pdf")) return cleaned;
  } catch {
    // URL ayrıştırılamazsa varsayılan dosya adına düş.
  }
  const safeId = String(transactionId || "invoice").replace(/[^a-zA-Z0-9_-]/g, "");
  return `DeployVera-Invoice-${safeId}.pdf`;
}

/**
 * Tamamlanan Paddle işlemi için resmi fatura PDF'ini indirir.
 * Paddle PDF'i henüz oluşturmadıysa veya indirme başarısız olursa `null` döner.
 */
export async function getTransactionInvoicePdf(transactionId, options = {}) {
  const id = String(transactionId || "").trim();
  if (!id) return null;
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const data = await paddleRequest(`/transactions/${encodeURIComponent(id)}/invoice`, {
      ...options,
      fetchImpl,
    });
    const url = typeof data?.url === "string" ? data.url.trim() : "";
    if (!url) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const pdfRes = await fetchImpl(url, { method: "GET", signal: controller.signal });
      if (!pdfRes.ok) return null;
      const buf = Buffer.from(await pdfRes.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_INVOICE_PDF_BYTES) return null;
      return {
        filename: pdfFilenameFromUrl(url, id),
        content: buf,
        contentType: "application/pdf",
        url,
      };
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return null;
  }
}

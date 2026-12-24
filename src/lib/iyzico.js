import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

/**
 * Iyzico Checkout Form istemcisi.
 *
 * Kütüphane yok — `iyzipay@2.0.69` kısa süreliğine denenip kaldırıldı
 * (eski bağımlılık zinciri 4 orta seviye güvenlik uyarısı getiriyordu,
 * bkz. PROJECT_STATUS.md). Node'un yerleşik `crypto` ve `fetch`'i yeterli:
 * IYZWSv2 imzası tek bir HMAC-SHA256, istek gövdesi düz JSON.
 *
 * Kaynak: docs.iyzico.com — HMACSHA256 Auth, Checkout Form Initialize/
 * Retrieve, Response Signature Validation, Webhook, Refund & Cancel
 * sayfaları (Eylül 2026 itibarıyla). Sandbox anahtarları geldiğinde bu
 * dosyadaki varsayımlar (özellikle imza alan sırası) gerçek yanıtlarla
 * bir kez daha doğrulanmalı.
 */

const API_KEY = process.env.IYZICO_API_KEY || "";
const SECRET_KEY = process.env.IYZICO_SECRET_KEY || "";
const BASE_URL = (process.env.IYZICO_BASE_URL || "https://sandbox-api.iyzipay.com").replace(/\/+$/, "");

export const isConfigured = () => Boolean(API_KEY && SECRET_KEY && BASE_URL);

/**
 * CF-Retrieve yanıtında `status`, yalnızca sorgunun Iyzico tarafından
 * işlenebildiğini anlatır. Para gerçekten tahsil edilmiş sayılmak için
 * ayrıca ödeme sonucunun `SUCCESS` ve fraud kararının `1` olması gerekir.
 * `fraudStatus=0`, sağlayıcı incelemesidir; hizmet bu aşamada açılmaz.
 */
export const paymentResultStatus = (payload) => {
  if (payload?.status !== "success" || payload?.paymentStatus !== "SUCCESS") return "FAILED";
  const fraudStatus = Number(payload?.fraudStatus);
  if (fraudStatus === 1) return "SUCCEEDED";
  if (fraudStatus === -1) return "FAILED";
  return "REVIEW";
};

export const isSuccessfulPaymentResult = (payload) =>
  paymentResultStatus(payload) === "SUCCEEDED";

export function checkoutInitializationMayHaveSucceeded(error, initialized) {
  return Boolean(initialized) || error?.code === "NETWORK" || error?.code === "SIGNATURE_INVALID" ||
    (error?.code === "HTTP" && Number(error?.detail?.status) >= 500);
}

export class IyzicoError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = "IyzicoError";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * randomKey: her istekte tekil, tahmin edilemez bir değer. Resmî örnekler
 * "geçerli zaman + rastgele rakamlar" biçiminde; aynısını üretiyoruz.
 */
function randomKey() {
  return `${Date.now()}${crypto.randomInt(100_000_000, 999_999_999)}`;
}

function hmacHex(key, message) {
  return crypto.createHmac("sha256", key).update(message, "utf8").digest("hex");
}

/** Sabit zamanlı hex karşılaştırma — imza doğrulamasında zamanlama sızıntısı olmasın. */
function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  let bufA, bufB;
  try {
    bufA = Buffer.from(a, "hex");
    bufB = Buffer.from(b, "hex");
  } catch {
    return false;
  }
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * IYZWSv2 Authorization başlığı.
 *
 * signature = HMAC-SHA256(secretKey, randomKey + uriPath + requestBodyJSON)
 * Authorization: IYZWSv2 base64("apiKey:…&randomKey:…&signature:…")
 * Aynı zamanda x-iyzi-rnd başlığında randomKey ayrıca gönderiliyor.
 */
function authorizationHeaders(path, bodyJson) {
  const rnd = randomKey();
  const signature = hmacHex(SECRET_KEY, `${rnd}${path}${bodyJson}`);
  const authParams = `apiKey:${API_KEY}&randomKey:${rnd}&signature:${signature}`;
  return {
    Authorization: `IYZWSv2 ${Buffer.from(authParams, "utf8").toString("base64")}`,
    "x-iyzi-rnd": rnd,
  };
}

/**
 * Tutarlardaki sondaki sıfırları temizler — Iyzico yanıt imzası tutarları
 * BÖYLE biçimlendirilmiş bekliyor ("120.00" değil "120", "120.50" değil
 * "120.5"). Temizlemezsek doğru yanıtı bile "imza uyuşmuyor" sanırız.
 */
export function trimPrice(value) {
  if (value === null || value === undefined) return "";
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  let text = num.toFixed(2);
  if (text.includes(".")) {
    text = text.replace(/0+$/, "").replace(/\.$/, "");
  }
  return text;
}

async function request(path, body) {
  if (!isConfigured()) {
    throw new IyzicoError("NOT_CONFIGURED", "Iyzico yapılandırılmamış (IYZICO_API_KEY / IYZICO_SECRET_KEY)");
  }

  const bodyJson = JSON.stringify(body);
  let response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...authorizationHeaders(path, bodyJson),
      },
      body: bodyJson,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new IyzicoError("NETWORK", `Iyzico'ya ulaşılamadı: ${error.message}`);
  }

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  // Iyzico iş kuralı hatalarında (reddedilen kart, geçersiz alan) da HTTP
  // 200 dönebiliyor — asıl sonuç gövdedeki `status`. HTTP seviyesinde
  // hata yalnızca gövde hiç ayrıştırılamadığında ya da 2xx dışı bir kod
  // geldiğinde (kimlik doğrulama/ağ sorunu) atılıyor.
  if (!response.ok || !payload) {
    throw new IyzicoError("HTTP", `Iyzico HTTP ${response.status}`, { status: response.status, payload });
  }

  return payload;
}

/**
 * Checkout Form başlatma. Başarılıysa `token` ve `paymentPageUrl` içeren
 * gövdeyi döndürür; çağıran taraf `token`'ı hash'leyip payment_attempts'e
 * yazmalı (bkz. lib/invoices.js) — ham token veritabanına YAZILMIYOR.
 */
export async function checkoutFormInitialize({
  conversationId,
  price,
  currency,
  callbackUrl,
  buyer,
  billingAddress,
  shippingAddress,
  basketItems,
  locale = "tr",
}) {
  const path = "/payment/iyzipos/checkoutform/initialize/auth/ecom";
  const body = {
    locale,
    conversationId,
    price,
    paidPrice: price,
    currency,
    basketId: conversationId,
    paymentGroup: "PRODUCT",
    callbackUrl,
    buyer,
    shippingAddress,
    billingAddress,
    basketItems,
  };

  const payload = await request(path, body);
  if (payload.status !== "success") {
    throw new IyzicoError(payload.errorCode || "INIT_FAILED", payload.errorMessage || "Ödeme başlatılamadı", payload);
  }

  const expected = hmacHex(SECRET_KEY, `${payload.conversationId}:${payload.token}`);
  if (!timingSafeEqualHex(payload.signature, expected)) {
    throw new IyzicoError("SIGNATURE_INVALID", "Iyzico başlatma yanıtının imzası doğrulanamadı", payload);
  }

  return payload;
}

/**
 * Checkout Form sonucunu sorgular (callback'ten gelen token ile).
 *
 * `status: 'success'` yalnızca SORGUNUN kendisinin başarılı olduğunu
 * gösteriyor; asıl ödeme sonucu ayrıca `paymentStatus` alanında. Yanıt
 * imzası da yalnızca `status: 'success'` olduğunda doğrulanabiliyor —
 * dokümantasyon başarısız sorgu gövdesinin tüm imza alanlarını taşıdığını
 * garanti etmiyor.
 */
export async function checkoutFormRetrieve({ token, conversationId, locale = "tr" }) {
  const path = "/payment/iyzipos/checkoutform/auth/ecom/detail";
  const payload = await request(path, { locale, conversationId, token });

  if (payload.status !== "success") {
    return payload;
  }

  const fields = [
    payload.paymentStatus,
    payload.paymentId,
    payload.currency,
    payload.basketId,
    payload.conversationId,
    trimPrice(payload.paidPrice),
    trimPrice(payload.price),
    payload.token,
  ].map((value) => (value === null || value === undefined ? "" : String(value)));

  const expected = hmacHex(SECRET_KEY, fields.join(":"));
  if (!timingSafeEqualHex(payload.signature, expected)) {
    throw new IyzicoError("SIGNATURE_INVALID", "Iyzico sonuç yanıtının imzası doğrulanamadı", payload);
  }

  return payload;
}

/**
 * X-IYZ-SIGNATURE-V3 doğrulaması (HPP/Checkout Form olayları).
 *
 * key = secretKey + iyziEventType + iyziPaymentId + token + paymentConversationId + status
 * signature = HMAC-SHA256(secretKey, key) → hex
 */
export function verifyWebhookSignature({
  iyziEventType,
  iyziPaymentId,
  token,
  paymentConversationId,
  status,
  signature,
}) {
  if (!isConfigured()) return false;
  const message = `${SECRET_KEY}${iyziEventType ?? ""}${iyziPaymentId ?? ""}${token ?? ""}${paymentConversationId ?? ""}${status ?? ""}`;
  const expected = hmacHex(SECRET_KEY, message);
  return timingSafeEqualHex(signature, expected);
}

/** Başarılı bir ödemenin bir kalemini iade eder. */
export async function refundPayment({ paymentTransactionId, price, currency, ip, conversationId }) {
  const path = "/payment/refund";
  const payload = await request(path, {
    conversationId,
    paymentTransactionId,
    price,
    currency,
    ip,
  });

  if (payload.status !== "success") {
    throw new IyzicoError(payload.errorCode || "REFUND_FAILED", payload.errorMessage || "İade başarısız", payload);
  }

  return payload;
}

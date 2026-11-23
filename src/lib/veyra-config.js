import crypto from "node:crypto";
import { inspect } from "node:util";

/**
 * Veyra "ask" proxy ayarları (docs/veyra-ask.md). Bayrak KAPALIYKEN başka hiçbir
 * değişken okunmaz ve doğrulanmaz. Açıkken eksik/hatalı değer açılışta net bir
 * hatayla durdurur; hata metni değişken ADINI söyler, DEĞERİNİ asla.
 *
 * Adres yalnız bu yapılandırmadan gelir (SSRF yok): http/https, kimlik bilgisi,
 * sorgu ve parça içermeyen sabit bir taban adres. İstemci verisi URL'ye girmez.
 */

export const VEYRA_ASK_PATH = "/internal/v1/ask";
export const VEYRA_TIMEOUT_MS = 120_000;
export const MIN_SECRET_LENGTH = 32;


function fail(name, reason) {
  throw new Error(`Veyra yapılandırması geçersiz: ${name} ${reason}`);
}

function requireSecret(env, name) {
  const value = env[name];
  if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) {
    fail(name, `VEYRA_ENABLED=true iken en az ${MIN_SECRET_LENGTH} karakter olmalı`);
  }
  return value;
}

function parseBaseUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) fail("VEYRA_URL", "VEYRA_ENABLED=true iken zorunlu");
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return fail("VEYRA_URL", "geçerli bir URL olmalı");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail("VEYRA_URL", "yalnız http veya https olabilir");
  if (url.username || url.password) fail("VEYRA_URL", "kimlik bilgisi içeremez");
  if (url.search || url.hash) fail("VEYRA_URL", "sorgu veya parça içeremez");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${VEYRA_ASK_PATH}`;
}

/** Sırlar console.log/JSON.stringify ile kazara dökülmesin. */
function sealed(config) {
  return Object.freeze(config);
}

export function loadVeyraConfig(env = process.env) {
  return sealed({
    enabled: true,
    askUrl: parseBaseUrl(env.VEYRA_URL),
    // Yönetici "Veyra'yı aç" bağlantısının kökü: VEYRA_URL'nin kökeni (yol/sorgu yok).
    publicOrigin: new URL(env.VEYRA_URL.trim()).origin,
    serviceKey: requireSecret(env, "VEYRA_SERVICE_KEY"),
    userRefSecret: requireSecret(env, "VEYRA_USER_REF_SECRET"),
    timeoutMs: VEYRA_TIMEOUT_MS,
  });
}

/** Ham kullanıcı kimliği Veyra'ya gitmez: HMAC-SHA256(VEYRA_USER_REF_SECRET, userId) hex. */
export function deriveUserRef(secret, userId) {
  return crypto.createHmac("sha256", secret).update(String(userId)).digest("hex");
}

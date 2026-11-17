import { sanitizeBuildLog } from "./build-log-sanitizer.js";

/**
 * Yalnız asistan yolu için ek maskeleme. Paylaşılan `sanitizeBuildLog`
 * davranışı değişmez; bu işlev onun ÇIKTISINA ek kurallar uygular.
 */

// Değeri bağlantı/sır taşıyabilecek ortam değişkeni adları.
const CONNECTION_KEY = /(?:URL|DSN|CONN|DATABASE|REDIS|MONGO|AMQP|SMTP)/i;
const REDACTED = "[REDACTED]";

// Herhangi bir şemada `scheme://kullanıcı:parola@` — şema ve ana makine kalır.
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi;
// `KEY=değer` (-e / --env / --build-arg sonrası dahil): tırnaklı ya da boşluğa kadar.
const ASSIGNMENT = /(\b[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)('[^']*'|"[^"]*"|[^\s,}'"]+)/g;
// JSON/YAML tarzı `"KEY": "değer"`.
const QUOTED_PAIR = /("[A-Za-z_][A-Za-z0-9_]*")(\s*:\s*)("[^"]*")/g;

const maskIfConnectionKey = (whole, key, separator) =>
  (CONNECTION_KEY.test(key) ? `${key}${separator}${REDACTED}` : whole);

export function redactForAssistant(value) {
  return sanitizeBuildLog(value)
    .replace(ASSIGNMENT, maskIfConnectionKey)
    .replace(QUOTED_PAIR, maskIfConnectionKey)
    .replace(URL_USERINFO, `$1${REDACTED}@`);
}

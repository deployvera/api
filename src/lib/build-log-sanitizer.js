// Coolify'nin bazı sürümleri helper komutunu deployment kaydına yazıyor.
// Komut, `-e NAME=value` biçimindeki runtime environment'ı içerdiği için
// ham build kaydı müşteriye veya panele asla aktarılmamalı.
const SENSITIVE_KEY = /(?:pass(?:word)?|secret|token|api[_-]?key|private[_-]?key|credential|encryption|authorization|cookie)/i;

const QUERY_VALUE = /'[^']*'|"[^"]*"|[^\s,}&]+(?:&(?![\w.%[\]-]+=)[^\s,}&]*)*/y;

function redactEnvironmentAssignment(whole, prefix, key) {
  return SENSITIVE_KEY.test(key) ? `${prefix}${key}=[REDACTED]` : whole;
}

/**
 * Anahtarı tek geçişte bulur, hassassa ardından gelen değeri kapatır. Tek düzenli ifadeye gömülü
 * `ad*SIR ad*` biçimi uzun bir satırda karesel sürüyordu (500 KB için 70 sn üstü) ve log müşteriden gelir.
 */
function maskSensitiveValues(text, keyPattern, valuePattern, mask) {
  let out = "";
  let from = 0;
  for (let key = keyPattern.exec(text); key; key = keyPattern.exec(text)) {
    if (!SENSITIVE_KEY.test(key[0])) continue;
    // URL sorgusunda (`?token=x&page=2`) değer sonraki `&ad=`da biter; başka yerde `&` parolanın parçası olabilir.
    const pattern = /[?&]/.test(text[key.index - 1] ?? "") ? QUERY_VALUE : valuePattern;
    pattern.lastIndex = keyPattern.lastIndex;
    if (!pattern.test(text)) continue;
    out += text.slice(from, keyPattern.lastIndex) + mask;
    from = keyPattern.lastIndex = pattern.lastIndex;
  }
  return out + text.slice(from);
}

/**
 * Sır maskeleme çekirdeği. Kısaltma yapmaz: arşiv (lib/log-archive.js) logun
 * başını da kanıt olarak saklar; panel yanıtları ise sanitizeBuildLog() ile
 * kısaltılır.
 */
export function redactBuildLog(value) {
  let text = String(value || "");

  // Loglar React tarafında yalnız text node olarak çizilir; yine de terminal
  // kontrol/bidi karakterlerini burada atarak görünmez yön değiştirme,
  // sahte satır ve kopyala-yapıştır yanıltmalarını engelliyoruz. Satır sonu
  // ve tab teşhis için korunur.
  text = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");

  // Docker/Compose shell argümanları. Değer tek tırnak, çift tırnak veya
  // Coolify'nin kaçırdığı `''\\''` dizisi olsa da boşluğa kadar tek argüman
  // olduğu için tamamını maskeleriz.
  text = text.replace(
    /((?:^|\s)-e\s+)([A-Za-z_][A-Za-z0-9_]*)=(?:'[^']*'|"[^"]*"|\S+)/g,
    redactEnvironmentAssignment,
  );
  text = text.replace(
    /((?:^|\s)--(?:build-arg|secret)\s+)([A-Za-z_][A-Za-z0-9_]*)=(?:'[^']*'|"[^"]*"|\S+)/g,
    redactEnvironmentAssignment,
  );

  // URL içine gömülü Git/token kimlik bilgileri ve yaygın HTTP auth biçimi.
  text = text.replace(/(https?:\/\/)([^\s/@:]+)(?::[^\s/@]*)?@/gi, "$1[REDACTED]@");
  text = text.replace(/(authorization:\s*(?:bearer|basic)\s+)[^\s"']+/gi, "$1[REDACTED]");

  // Shell/JSON env dökümlerindeki hassas anahtarların değerlerini de kapat.
  text = maskSensitiveValues(text, /\b[A-Za-z0-9_-]+\s*=\s*/g, /'[^']*'|"[^"]*"|[^\s,}]+/y, "[REDACTED]");
  text = maskSensitiveValues(text, /"[A-Za-z0-9_-]+"\s*:\s*/g, /"[^"]*"/y, '"[REDACTED]"');

  return text;
}

export function sanitizeBuildLog(value) {
  const text = redactBuildLog(value);
  // Sağlayıcının beklenmedik büyüklükte yanıtıyla admin tarayıcısının
  // kilitlenmesini önle. Son kısım genellikle gerçek hata sebebini taşır.
  return text.length > 500_000 ? `[...log truncated...]\n${text.slice(-500_000)}` : text;
}

/**
 * Çalışma zamanı (runtime) log yanıtı: Coolify'dan dönen metin ya da `{ logs }` / alt-konteyner
 * dizileri içindeki TÜM metinler sır maskelemeden geçer (jeton ve müşteri yanıtları dahil).
 * Yapı korunur; kısaltma yapılmaz.
 */
export function redactRuntimeLogs(value, depth = 0) {
  if (typeof value === "string") return redactBuildLog(value);
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactRuntimeLogs(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactRuntimeLogs(item, depth + 1)]));
}

const SGR = /\u001b\[[0-9;:]*m/g;

/**
 * Tek satır, logun kendi renkleri (SGR) korunarak. Renk kodları maskeleme desenlerini bölebildiği için
 * sır denetimi renksiz metinde yapılır; bir şey maskelendiyse satır renksiz döner.
 */
export function redactLogLineKeepingColors(value) {
  const raw = String(value ?? "");
  const plain = raw.replace(SGR, "");
  const redacted = redactBuildLog(plain);
  if (plain === raw || redacted !== plain) return redacted;
  return raw;
}

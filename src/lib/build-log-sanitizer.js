// Coolify'nin bazı sürümleri helper komutunu deployment kaydına yazıyor.
// Komut, `-e NAME=value` biçimindeki runtime environment'ı içerdiği için
// ham build kaydı müşteriye veya panele asla aktarılmamalı.
const SENSITIVE_KEY = /(?:pass(?:word)?|secret|token|api[_-]?key|private[_-]?key|credential|encryption|authorization|cookie)/i;

function redactEnvironmentAssignment(whole, prefix, key) {
  return SENSITIVE_KEY.test(key) ? `${prefix}${key}=[REDACTED]` : whole;
}

  let text = String(value || "");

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

  return text;
}

// TXT değer normalleştirme: bazı DNS panelleri (Natro, GoDaddy…) değeri tırnak içinde
// saklatır ya da müşteri tırnaklı yapıştırır; resolveTxt bu durumda `"abc"` döndürür.
const QUOTES = `"“”‘’`;
const isQuote = (ch) => QUOTES.includes(ch);
const INNER_SEPARATOR = new RegExp(`[${QUOTES}]\\s*[${QUOTES}]`, "g");

/** resolveTxt satırını (parça dizisi ya da düz metin) tek karşılaştırılabilir değere indirger. */
export function normalizeTxtValue(raw) {
  let value = Array.isArray(raw) ? raw.map((part) => String(part)).join("") : String(raw ?? "");
  value = value.trim();
  while (value.length >= 2 && isQuote(value[0]) && isQuote(value[value.length - 1])) {
    value = value.slice(1, -1).trim();
  }
  // 255 karakter bölmesinden gelen `abc" "def` (dış tırnaklar soyulduktan sonra) birleştirilir.
  return value.replace(INNER_SEPARATOR, "").trim();
}

/** Normalleştirme sonrası TAM eşitlik (büyük/küçük harf duyarlı); alt dizgi eşleşmesi kabul edilmez. */
export function txtValueMatches(raw, expected) {
  const want = normalizeTxtValue(expected);
  return want !== "" && normalizeTxtValue(raw) === want;
}

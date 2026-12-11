/**
 * Fatura tutar dökümü (liste fiyatı -> indirim -> net -> KDV -> toplam). Panel hiçbir tutar HESAPLAMAZ; bu çıktıyı gösterir.
 *
 * Veri modeli (db/011, 155, 162, 238): `subtotal` indirim SONRASI KDV hariç tutardır, `total = subtotal + tax_amount`
 * (KDV hesabı değişmez), `discount_amount` Paddle'ın bildirdiği indirim tutarıdır.
 * Liste fiyatı geçmişte saklanmadı; kesin tutar yeniden kurulamadığından `list_price = subtotal + discount_amount` türetilir.
 * Yüzde saklıysa (`discount_percent`) o kullanılır; değilse `discount_amount / list_price` oranından yuvarlanır
 * (örn. 100 + 100 = 200 -> %50).
 * İndirim tutarı 0 ise döküm `discount: null` döner; tek istisna liste fiyatı bilinmeyen %100 kurucu/ücretsiz indirimdir (kind FREE, amount null).
 */
const cents = (value) => Math.round(Number(value ?? 0) * 100) || 0;
const fixed = (c) => (c / 100).toFixed(2);

/** @returns {{currency:string, list_price:string, discount:null|{kind:string, code:string|null, percent:string|null, amount:string|null}, net_subtotal:string, tax_rate:string, tax_amount:string, total:string}} */
export function invoiceBreakdown(invoice = {}) {
  const net = Math.max(0, cents(invoice.subtotal));
  const discountAmount = Math.max(0, cents(invoice.discount_amount));
  const list = net + discountAmount;

  let discount = null;
  const storedPercent = invoice.discount_percent != null && invoice.discount_percent !== "" ? Number(invoice.discount_percent) : null;
  // %100 indirimde liste fiyatı bilinmiyorsa (tutar yazılmadı) satır yine gösterilir: etiket "Tam indirim", tutar yok (amount: null).
  const unknownFull = discountAmount === 0 && storedPercent != null && storedPercent >= 100
    && (invoice.discount_kind === "FOUNDER" || invoice.discount_kind === "FREE" || invoice.is_free_discount === true);
  if (discountAmount > 0 || unknownFull) {
    const derived = list > 0 && discountAmount > 0 ? Math.round((discountAmount / list) * 10000) / 100 : null;
    let percent = storedPercent != null ? Math.min(100, Math.max(0, storedPercent)) : derived;
    // Saklı yüzde 0 iken tutar > 0 ise "%0" yazılmaz: yüzde bilinmiyor sayılır (yalnız kod ya da "İndirim" görünür).
    if (percent != null && percent <= 0) percent = null;
    const code = String(invoice.discount_code ?? "").trim() || null;
    const kind = unknownFull
      ? "FREE"
      : invoice.discount_kind || (invoice.is_free_discount ? "FREE" : code ? "CODE" : "OTHER");
    discount = {
      kind: String(kind).toUpperCase(),
      code,
      percent: percent == null || !Number.isFinite(percent) ? null : percent.toFixed(2),
      amount: unknownFull ? null : fixed(discountAmount),
    };
  }

  return {
    currency: String(invoice.currency ?? "TRY").trim(),
    list_price: fixed(list),
    discount,
    net_subtotal: fixed(net),
    tax_rate: Number(invoice.tax_rate ?? 0).toFixed(2),
    tax_amount: fixed(Math.max(0, cents(invoice.tax_amount))),
    total: fixed(Math.max(0, cents(invoice.total))),
  };
}

/** Yüzdeyi kısa yazar: 50.00 -> "50", 33.33 -> "33,33" (virgül: TR/DE/FR; diğer dillerde nokta). */
function percentText(percent, lang) {
  if (percent == null) return null;
  const n = Number(percent);
  if (!Number.isFinite(n)) return null;
  const text = Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return ["tr", "de", "fr"].includes(lang) ? text.replace(".", ",") : text;
}

const LABELS = {
  tr: { discount: "İndirim", founder: "Kurucu indirimi", free: "Tam indirim", list: "Liste fiyatı (KDV hariç)" },
  en: { discount: "Discount", founder: "Founder discount", free: "Full discount", list: "List price (before VAT)" },
  de: { discount: "Rabatt", founder: "Gründerrabatt", free: "Voller Rabatt", list: "Listenpreis (ohne MwSt.)" },
  fr: { discount: "Remise", founder: "Remise fondateur", free: "Remise totale", list: "Prix catalogue (HT)" },
  zh: { discount: "折扣", founder: "创始用户折扣", free: "全额折扣", list: "标价（不含税）" },
};

/** Örnek: `İndirim (KOD123, %50)`, `Kurucu indirimi (%50)`, `Tam indirim (%100)`. */
export function discountLabel(discount, lang = "tr") {
  const L = LABELS[lang] ?? LABELS.en;
  if (!discount) return "";
  const base = discount.kind === "FOUNDER" ? L.founder : discount.kind === "FREE" ? L.free : L.discount;
  const pct = percentText(discount.percent, LABELS[lang] ? lang : "en");
  const inner = [discount.kind === "CODE" || discount.kind === "OTHER" ? discount.code : null, pct == null ? null : (lang === "fr" || lang === "de" ? `${pct} %` : lang === "zh" ? `${pct}%` : `%${pct}`)]
    .filter(Boolean).join(", ");
  // FOUNDER/FREE etiketi kodu yazmaz; kod yalnız kod indiriminde görünür.
  return inner ? `${base} (${inner})` : base;
}

export const listPriceLabel = (lang = "tr") => (LABELS[lang] ?? LABELS.en).list;

/** "−1.098,42 ₺" için tutar parçası; tutar bilinmiyorsa boş ("Tam indirim (%100)" tek başına yazılır). */
export const hasDiscountAmount = (discount) => discount?.amount != null;

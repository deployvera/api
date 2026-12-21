/**
 * İlkeler: kişisel, kısa, tek bağlantı; yalnızca doğrulanabilir ifadeler.
 * Sahte kıtlık/geri sayım/kullanıcı sayısı/garanti sözü YOK. İndirim cümlesi
 * yalnızca offer.active iken eklenir; bitiş tarihi yalnızca verilmişse yazılır.
 */
import { UPGRADE_PLAN_ID } from "./upgrade-discount.js";

export const UPSELL_LANGS = ["tr", "en", "de", "fr", "zh"];
export const UPSELL_STAGES = ["day7_custom_domain", "day21_growth", "limit_pressure"];

const LOCALE = { tr: "tr-TR", en: "en-US", de: "de-DE", fr: "fr-FR", zh: "zh-CN" };
const CURRENCY_FOR_LANG = { tr: "TRY", en: "USD", zh: "USD", de: "EUR", fr: "EUR" };

export function currencyForLang(lang) {
  return CURRENCY_FOR_LANG[lang] || "USD";
}

export function cleanProject(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

export function money(amount, currency, lang) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Intl.NumberFormat(LOCALE[lang], {
    style: "currency",
    currency,
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(n);
}

export function dateText(iso, lang) {
  if (!iso) return null;
  return new Intl.DateTimeFormat(LOCALE[lang], { dateStyle: "long", timeZone: "Europe/Istanbul" }).format(new Date(iso));
}

export function upsellOrderUrl({ panel, offer, lang }) {
  const q = new URLSearchParams({ category: "container", plan: UPGRADE_PLAN_ID, period: "monthly", currency: currencyForLang(lang) });
  if (offer?.active && offer.code) q.set("discount", offer.code);
  return `${panel}/clientarea/order?${q}`;
}

/**
 * @param {{lang:string, stage:string, firstName?:string, project?:string, limit?:"resource"|"domain",
 *   offer?:{active:boolean,percent:number,endsAt?:string|null}, monthlyPrice?:number|null}} p
 */
export function upsellCopy({ lang, stage, firstName = "", project = "", limit = "resource", offer = null, monthlyPrice = null }) {
  const L = UPSELL_LANGS.includes(lang) ? lang : "en";
  const S = UPSELL_STAGES.includes(stage) ? stage : "day7_custom_domain";
  const cur = currencyForLang(L);
  const proj = cleanProject(project);
  const on = Boolean(offer?.active);
  const pct = offer?.percent ?? 50;
  const ends = on ? dateText(offer.endsAt, L) : null;
  const regular = money(monthlyPrice, cur, L);
  const reduced = monthlyPrice ? money(Number(monthlyPrice) * (1 - pct / 100), cur, L) : null;
  const priceLine = on && regular && reduced ? `${regular} → ${reduced}` : regular;
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const domainLimit = S === "limit_pressure" && limit === "domain";

  const T = {
    tr: {
      greeting: hi("Merhaba", ","),
        : S === "limit_pressure" ? "Ücretsiz plan sınırına yaklaştınız"
        : (proj ? `${proj} için kendi alan adınız` : "Projenize kendi alan adınızı bağlamak ister misiniz?"),
      lead: S === "limit_pressure"
        : S === "day21_growth"
      offer: on ? `Bağlantıda sınırlı sayıda kurucu müşteriye özel %${pct} indirim kodu hazır; aboneliğin her yenilemesinde geçerli${ends ? ` (${ends} tarihine kadar)` : ""}.` : "",
      help: "Tek tıkla geçiş yapabilirsiniz. Takılırsanız bu e-postaya yanıt verin, birebir yardımcı olurum. Aboneliği istediğiniz zaman iptal edebilirsiniz.",
      sign: "Alex, DeployVera",
      footer: "Ücretsiz planınız süre sınırı olmadan açık kalmaya devam eder.",
    },
    en: {
      greeting: hi("Hi", ","),
        : S === "limit_pressure" ? "You are close to the free plan limit"
        : (proj ? `A custom domain for ${proj}?` : "Want your own domain on your project?"),
      lead: S === "limit_pressure"
        : S === "day21_growth"
      offer: on ? `A ${pct}% discount code for a limited number of founding customers is built into the link; it applies to every renewal of the subscription${ends ? ` (until ${ends})` : ""}.` : "",
      help: "Switching takes one click. If you get stuck, reply to this email and I will help you one-on-one. You can cancel any time.",
      sign: "Alex, DeployVera",
      footer: "Your free plan stays active with no time limit.",
    },
    de: {
      greeting: hi("Hallo", ","),
        : S === "limit_pressure" ? "Sie nähern sich dem Limit des Gratis-Tarifs"
        : (proj ? `Eine eigene Domain für ${proj}?` : "Eigene Domain für Ihr Projekt?"),
      lead: S === "limit_pressure"
        : S === "day21_growth"
      offer: on ? `Ein ${pct} %-Rabattcode für eine begrenzte Zahl an Gründerkunden steckt im Link; er gilt für jede Verlängerung des Abos${ends ? ` (bis ${ends})` : ""}.` : "",
      help: "Der Wechsel geht mit einem Klick. Wenn Sie nicht weiterkommen, antworten Sie auf diese E-Mail, dann helfe ich Ihnen persönlich. Sie können jederzeit kündigen.",
      sign: "Alex, DeployVera",
      footer: "Ihr Gratis-Tarif bleibt ohne Zeitlimit bestehen.",
    },
    fr: {
      greeting: hi("Bonjour", ","),
        : S === "limit_pressure" ? "Vous approchez de la limite de l'offre gratuite"
        : (proj ? `Un domaine personnalisé pour ${proj} ?` : "Un domaine personnalisé pour votre projet ?"),
      lead: S === "limit_pressure"
        : S === "day21_growth"
      offer: on ? `Un code de réduction de ${pct} % pour un nombre limité de clients fondateurs est intégré au lien ; il s'applique à chaque renouvellement de l'abonnement${ends ? ` (jusqu'au ${ends})` : ""}.` : "",
      help: "Le passage se fait en un clic. En cas de blocage, répondez à cet e-mail et je vous aiderai personnellement. Vous pouvez résilier à tout moment.",
      sign: "Alex, DeployVera",
      footer: "Votre offre gratuite reste active sans limite de durée.",
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
        : S === "limit_pressure" ? "你的免费套餐快到上限了"
        : (proj ? `给 ${proj} 绑定自己的域名？` : "想给项目绑定自己的域名吗？"),
      lead: S === "limit_pressure"
        : S === "day21_growth"
      offer: on ? `链接里已带上创始客户专属的 ${pct}% 折扣码（名额有限），订阅的每一次续费都有效${ends ? `（截至 ${ends}）` : ""}。` : "",
      help: "一键即可升级。遇到问题请直接回复此邮件，我会一对一协助你。可随时取消订阅。",
      sign: "Alex，DeployVera",
      footer: "你的免费套餐将继续保留，没有时间限制。",
    },
  }[L];
  return { ...T, lang: L, stage: S };
}

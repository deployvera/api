/**
 * Ücretsiz -> Studio yükseltme e-postası metinleri (5 dil x 3 aşama).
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
      subject: domainLimit ? "Kendi alan adınız için Studio yeterli"
        : S === "limit_pressure" ? "Ücretsiz plan sınırına yaklaştınız"
        : S === "day21_growth" ? (proj ? `${proj} büyüyor, Studio'ya geçmek ister misiniz?` : "Projeniz büyüyor, Studio'ya geçmek ister misiniz?")
        : (proj ? `${proj} için kendi alan adınız` : "Projenize kendi alan adınızı bağlamak ister misiniz?"),
      lead: S === "limit_pressure"
        ? `${proj ? `${proj} projeniz` : "Projeniz"} ${domainLimit ? "özel alan adı gerektiriyor; ücretsiz planda bu yok" : "ücretsiz planın kaynak sınırına dayandı"}. Studio ile 3 uygulama, 1 GB RAM, özel alan adı ve yönetilen veritabanı gelir.`
        : S === "day21_growth"
          ? `${proj ? `${proj} projeniz` : "Uygulamanız"} 3 haftadır canlıda. Büyümeye hazırsanız Studio ile 3 uygulama, 1 GB RAM, özel alan adı ve yönetilen veritabanı kullanabilirsiniz.`
          : `${proj ? `${proj} projeniz` : "Uygulamanız"} canlıda. Studio ile kendi alan adınızı (ör. benimsitem.com) ücretsiz SSL ile bağlayabilir, 3 uygulama ve 1 GB RAM kullanabilirsiniz.`,
      price: priceLine ? `Studio aylık: ${priceLine}. Ödeme ekranında gösterilen tutar geçerlidir.` : "",
      offer: on ? `Bağlantıda sınırlı sayıda kurucu müşteriye özel %${pct} indirim kodu hazır; aboneliğin her yenilemesinde geçerli${ends ? ` (${ends} tarihine kadar)` : ""}.` : "",
      help: "Tek tıkla geçiş yapabilirsiniz. Takılırsanız bu e-postaya yanıt verin, birebir yardımcı olurum. Aboneliği istediğiniz zaman iptal edebilirsiniz.",
      cta: on ? "İndirimli Studio'ya geçin" : "Studio'ya geçin",
      sign: "Alex, DeployVera",
      footer: "Ücretsiz planınız süre sınırı olmadan açık kalmaya devam eder.",
    },
    en: {
      greeting: hi("Hi", ","),
      subject: domainLimit ? "Studio lets you connect your own domain"
        : S === "limit_pressure" ? "You are close to the free plan limit"
        : S === "day21_growth" ? (proj ? `${proj} is growing. Ready for Studio?` : "Your project is growing. Ready for Studio?")
        : (proj ? `A custom domain for ${proj}?` : "Want your own domain on your project?"),
      lead: S === "limit_pressure"
        ? `${proj ? `Your project ${proj}` : "Your project"} ${domainLimit ? "needs a custom domain, which the free plan does not include" : "has reached the free plan's resource limit"}. Studio gives you 3 apps, 1 GB RAM, custom domains and a managed database.`
        : S === "day21_growth"
          ? `${proj ? `Your project ${proj}` : "Your app"} has been live for 3 weeks. When you are ready to grow, Studio gives you 3 apps, 1 GB RAM, custom domains and a managed database.`
          : `${proj ? `Your project ${proj}` : "Your app"} is live. With Studio you can connect your own domain (e.g. myapp.com) with free SSL, run 3 apps and use 1 GB RAM.`,
      price: priceLine ? `Studio per month: ${priceLine}. The amount shown at checkout applies.` : "",
      offer: on ? `A ${pct}% discount code for a limited number of founding customers is built into the link; it applies to every renewal of the subscription${ends ? ` (until ${ends})` : ""}.` : "",
      help: "Switching takes one click. If you get stuck, reply to this email and I will help you one-on-one. You can cancel any time.",
      cta: on ? "Get Studio with the discount" : "Upgrade to Studio",
      sign: "Alex, DeployVera",
      footer: "Your free plan stays active with no time limit.",
    },
    de: {
      greeting: hi("Hallo", ","),
      subject: domainLimit ? "Mit Studio verbinden Sie Ihre eigene Domain"
        : S === "limit_pressure" ? "Sie nähern sich dem Limit des Gratis-Tarifs"
        : S === "day21_growth" ? (proj ? `${proj} wächst. Zeit für Studio?` : "Ihr Projekt wächst. Zeit für Studio?")
        : (proj ? `Eine eigene Domain für ${proj}?` : "Eigene Domain für Ihr Projekt?"),
      lead: S === "limit_pressure"
        ? `${proj ? `Ihr Projekt ${proj}` : "Ihr Projekt"} ${domainLimit ? "braucht eine eigene Domain, die der Gratis-Tarif nicht enthält" : "hat das Ressourcenlimit des Gratis-Tarifs erreicht"}. Studio bietet 3 Apps, 1 GB RAM, eigene Domains und eine verwaltete Datenbank.`
        : S === "day21_growth"
          ? `${proj ? `Ihr Projekt ${proj}` : "Ihre App"} läuft seit 3 Wochen. Mit Studio bekommen Sie 3 Apps, 1 GB RAM, eigene Domains und eine verwaltete Datenbank.`
          : `${proj ? `Ihr Projekt ${proj}` : "Ihre App"} ist live. Mit Studio verbinden Sie Ihre eigene Domain (z. B. meineapp.de) mit kostenlosem SSL, nutzen 3 Apps und 1 GB RAM.`,
      price: priceLine ? `Studio pro Monat: ${priceLine}. Maßgeblich ist der Betrag im Bezahlfenster.` : "",
      offer: on ? `Ein ${pct} %-Rabattcode für eine begrenzte Zahl an Gründerkunden steckt im Link; er gilt für jede Verlängerung des Abos${ends ? ` (bis ${ends})` : ""}.` : "",
      help: "Der Wechsel geht mit einem Klick. Wenn Sie nicht weiterkommen, antworten Sie auf diese E-Mail, dann helfe ich Ihnen persönlich. Sie können jederzeit kündigen.",
      cta: on ? "Studio mit Rabatt wählen" : "Auf Studio upgraden",
      sign: "Alex, DeployVera",
      footer: "Ihr Gratis-Tarif bleibt ohne Zeitlimit bestehen.",
    },
    fr: {
      greeting: hi("Bonjour", ","),
      subject: domainLimit ? "Avec Studio, connectez votre propre domaine"
        : S === "limit_pressure" ? "Vous approchez de la limite de l'offre gratuite"
        : S === "day21_growth" ? (proj ? `${proj} grandit. Et si vous passiez à Studio ?` : "Votre projet grandit. Et si vous passiez à Studio ?")
        : (proj ? `Un domaine personnalisé pour ${proj} ?` : "Un domaine personnalisé pour votre projet ?"),
      lead: S === "limit_pressure"
        ? `${proj ? `Votre projet ${proj}` : "Votre projet"} ${domainLimit ? "a besoin d'un domaine personnalisé, absent de l'offre gratuite" : "a atteint la limite de ressources de l'offre gratuite"}. Avec Studio, vous avez 3 apps, 1 Go de RAM, des domaines personnalisés et une base de données gérée.`
        : S === "day21_growth"
          ? `${proj ? `Votre projet ${proj}` : "Votre application"} est en ligne depuis 3 semaines. Avec Studio : 3 apps, 1 Go de RAM, domaines personnalisés et base de données gérée.`
          : `${proj ? `Votre projet ${proj}` : "Votre application"} est en ligne. Avec Studio, connectez votre propre domaine (ex. monsite.fr) avec SSL gratuit, 3 apps et 1 Go de RAM.`,
      price: priceLine ? `Studio par mois : ${priceLine}. Le montant affiché au paiement fait foi.` : "",
      offer: on ? `Un code de réduction de ${pct} % pour un nombre limité de clients fondateurs est intégré au lien ; il s'applique à chaque renouvellement de l'abonnement${ends ? ` (jusqu'au ${ends})` : ""}.` : "",
      help: "Le passage se fait en un clic. En cas de blocage, répondez à cet e-mail et je vous aiderai personnellement. Vous pouvez résilier à tout moment.",
      cta: on ? "Choisir Studio avec la réduction" : "Passer à Studio",
      sign: "Alex, DeployVera",
      footer: "Votre offre gratuite reste active sans limite de durée.",
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
      subject: domainLimit ? "升级 Studio 即可绑定自己的域名"
        : S === "limit_pressure" ? "你的免费套餐快到上限了"
        : S === "day21_growth" ? (proj ? `${proj} 越做越大了，要升级 Studio 吗？` : "项目越做越大了，要升级 Studio 吗？")
        : (proj ? `给 ${proj} 绑定自己的域名？` : "想给项目绑定自己的域名吗？"),
      lead: S === "limit_pressure"
        ? `${proj ? `你的项目 ${proj}` : "你的项目"}${domainLimit ? "需要自定义域名，免费套餐不包含" : "已达到免费套餐的资源上限"}。Studio 提供 3 个应用、1 GB 内存、自定义域名和托管数据库。`
        : S === "day21_growth"
          ? `${proj ? `你的项目 ${proj}` : "你的应用"}已上线 3 周。想继续扩展的话，Studio 提供 3 个应用、1 GB 内存、自定义域名和托管数据库。`
          : `${proj ? `你的项目 ${proj}` : "你的应用"}已上线。升级 Studio 即可绑定自己的域名（如 myapp.com）并使用免费 SSL，最多 3 个应用、1 GB 内存。`,
      price: priceLine ? `Studio 每月：${priceLine}。以结账页面显示的金额为准。` : "",
      offer: on ? `链接里已带上创始客户专属的 ${pct}% 折扣码（名额有限），订阅的每一次续费都有效${ends ? `（截至 ${ends}）` : ""}。` : "",
      help: "一键即可升级。遇到问题请直接回复此邮件，我会一对一协助你。可随时取消订阅。",
      cta: on ? "以折扣价升级 Studio" : "升级到 Studio",
      sign: "Alex，DeployVera",
      footer: "你的免费套餐将继续保留，没有时间限制。",
    },
  }[L];
  return { ...T, lang: L, stage: S };
}

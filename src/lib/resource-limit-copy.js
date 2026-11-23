// Ücretli planda kaynak sınırına yaklaşan hizmet için e-posta metni (5 dil).
// - "upgrade": bir üst paket var -> paketin CPU/RAM/fiyatı ve sipariş bağlantısı
// - "custom":  en üst pakette -> ihtiyaca göre özelleştirilmiş paket için yanıt ver
// Tetik: scripts/ops/memory-pressure-guard.sh (RAM/CPU >= %80 x 30 dk ya da RAM'de takılma x 10 dk).
import { currencyForLang } from "./upgrade-upsell-copy.js";

export const RESOURCE_LIMIT_LANGS = ["tr", "en", "de", "fr", "zh"];
const LOCALES = { tr: "tr-TR", en: "en-US", de: "de-DE", fr: "fr-FR", zh: "zh-CN" };

export function planLabel(name, lang) {
  if (name && typeof name === "object") return name[lang] || name.en || name.tr || "";
  if (typeof name === "string") {
    try { return planLabel(JSON.parse(name), lang); } catch { return name; }
  }
  return "";
}

function money(amount, currency, lang) {
  if (amount == null || !Number.isFinite(Number(amount)) || Number(amount) <= 0) return "";
  try {
    return new Intl.NumberFormat(LOCALES[lang], { style: "currency", currency, maximumFractionDigits: 2 }).format(Number(amount));
  } catch { return `${amount} ${currency}`; }
}

function clean(text) {
  return String(text || "").replace(/[\r\n<>]/g, " ").trim().slice(0, 80);
}

const memoryText = (mb) => (Number(mb) >= 1024 ? `${Number(mb) / 1024} GB` : `${Number(mb)} MB`);

/**
 * @param {{lang:string, firstName?:string, project?:string, reason?:"ram"|"cpu"|"ram-takilma",
 *   current:{name:any}, next?:{name:any, cpu:number, memoryMb:number, prices:{TRY?:number,USD?:number,EUR?:number}}|null}} p
 */
export function resourceLimitCopy({ lang, firstName = "", project = "", reason = "ram", current, next = null }) {
  const L = RESOURCE_LIMIT_LANGS.includes(lang) ? lang : "en";
  const proj = clean(project);
  const cur = clean(planLabel(current?.name, L));
  const nxt = next ? clean(planLabel(next.name, L)) : "";
  const currency = currencyForLang(L);
  const price = next ? money(next.prices?.[currency], currency, L) : "";
  const cpu = next ? Number(next.cpu) : 0;
  const ram = next ? memoryText(next.memoryMb) : "";
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const variant = next ? "upgrade" : "custom";

  const T = {
    tr: {
      res: reason === "cpu" ? "CPU" : "RAM",
      greeting: hi("Merhaba", ","),
      lead: (r) => reason === "ram-takilma"
      offer: next
        ? `${nxt} paketinde ${cpu} vCPU ve ${ram} RAM var${price ? `; aylık ${price}` : ""}.`
      help: next
      mailSubject: "Özel paket talebi",
      sign: "Alex, DeployVera",
    },
    en: {
      res: reason === "cpu" ? "CPU" : "RAM",
      greeting: hi("Hi", ","),
      subject: next ? `${proj || "Your project"} is close to its resource limit` : `A custom plan for ${proj || "your project"}`,
      lead: (r) => reason === "ram-takilma"
        ? `${proj || "Your project"} reached the RAM limit of the ${cur} plan and slowed down because of it.`
        : `${proj || "Your project"} has been using more than 80% of the ${cur} plan's ${r} limit for the last 30 minutes.`,
      offer: next
        ? `The ${nxt} plan comes with ${cpu} vCPU and ${ram} RAM${price ? `, ${price} per month` : ""}.`
        : `${cur} is our largest plan. If you need more CPU, RAM or disk, we can put together a plan tailored to your needs.`,
      help: next
        ? "If you want to upgrade, you can get the new plan from the link. To move your projects to it, just reply to this email and we will do it together."
        : "Reply to this email with a short note on what you need and we will take a look together.",
      cta: next ? `Upgrade to ${nxt}` : "Request a custom plan",
      mailSubject: "Custom plan request",
      sign: "Alex, DeployVera",
    },
    de: {
      res: reason === "cpu" ? "CPU" : "RAM",
      greeting: hi("Hallo", ","),
      subject: next ? `${proj || "Ihr Projekt"} nähert sich dem Ressourcenlimit` : `Ein individueller Tarif für ${proj || "Ihr Projekt"}`,
      lead: (r) => reason === "ram-takilma"
        ? `${proj || "Ihr Projekt"} hat das RAM-Limit des Tarifs ${cur} erreicht und wurde dadurch langsamer.`
        : `${proj || "Ihr Projekt"} nutzt seit 30 Minuten mehr als 80 % des ${r}-Limits im Tarif ${cur}.`,
      offer: next
        ? `Der Tarif ${nxt} bietet ${cpu} vCPU und ${ram} RAM${price ? `, ${price} pro Monat` : ""}.`
        : `${cur} ist unser größter Tarif. Wenn Sie mehr CPU, RAM oder Speicher brauchen, stellen wir Ihnen einen individuellen Tarif zusammen.`,
      help: next
        : "Antworten Sie auf diese E-Mail mit einer kurzen Beschreibung Ihres Bedarfs, wir schauen es uns gemeinsam an.",
      cta: next ? `Auf ${nxt} upgraden` : "Individuellen Tarif anfragen",
      mailSubject: "Anfrage individueller Tarif",
      sign: "Alex, DeployVera",
    },
    fr: {
      res: reason === "cpu" ? "CPU" : "RAM",
      greeting: hi("Bonjour", ","),
      subject: next ? `${proj || "Votre projet"} approche de sa limite de ressources` : `Une offre sur mesure pour ${proj || "votre projet"}`,
      lead: (r) => reason === "ram-takilma"
        ? `${proj || "Votre projet"} a atteint la limite de RAM de l'offre ${cur} et a ralenti pour cette raison.`
        : `${proj || "Votre projet"} utilise plus de 80 % de la limite ${r} de l'offre ${cur} depuis 30 minutes.`,
      offer: next
        ? `L'offre ${nxt} comprend ${cpu} vCPU et ${ram} de RAM${price ? `, ${price} par mois` : ""}.`
        : `${cur} est notre offre la plus grande. S'il vous faut plus de CPU, de RAM ou de disque, nous pouvons préparer une offre adaptée à vos besoins.`,
      help: next
        : "Répondez à cet e-mail en décrivant brièvement vos besoins, nous regarderons cela ensemble.",
      cta: next ? `Passer à ${nxt}` : "Demander une offre sur mesure",
      mailSubject: "Demande d'offre sur mesure",
      sign: "Alex, DeployVera",
    },
    zh: {
      res: reason === "cpu" ? "CPU" : "内存",
      lead: (r) => reason === "ram-takilma"
      offer: next
        ? `${nxt} 套餐提供 ${cpu} 个 vCPU 和 ${ram} 内存${price ? `，每月 ${price}` : ""}。`
      help: next
        ? "如需升级，可通过链接购买新套餐。如需将项目迁移到新套餐，直接回复此邮件即可，我们一起完成。"
      cta: next ? `升级至 ${nxt}` : "申请定制套餐",
      mailSubject: "定制套餐申请",
      sign: "Alex，DeployVera",
    },
  }[L];

  return {
    lang: L,
    variant,
    subject: T.subject,
    greeting: T.greeting,
    lead: T.lead(T.res),
    offer: T.offer,
    help: T.help,
    cta: T.cta,
    mailSubject: T.mailSubject,
    sign: T.sign,
    footer: T.footer,
  };
}

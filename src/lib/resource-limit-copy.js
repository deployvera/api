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
      subject: next ? `${proj || "Projeniz"} kaynak sınırına yaklaşıyor` : `${proj || "Projeniz"} için size özel paket`,
      lead: (r) => reason === "ram-takilma"
        ? `${proj ? `${proj} projeniz` : "Projeniz"} ${cur} paketinin RAM sınırına dayandı ve bu yüzden yavaşladı.`
        : `${proj ? `${proj} projeniz` : "Projeniz"} son 30 dakikadır ${cur} paketinin ${r} sınırının %80'inden fazlasını kullanıyor.`,
      offer: next
        ? `${nxt} paketinde ${cpu} vCPU ve ${ram} RAM var${price ? `; aylık ${price}` : ""}.`
        : `${cur} en üst paketimiz. Daha fazla CPU, RAM veya disk gerekiyorsa ihtiyacınıza göre özelleştirilmiş bir paket hazırlayabiliriz.`,
      help: next
        ? "Yükseltmek isterseniz bağlantıdan yeni paketi alabilirsiniz. Projelerinizi yeni pakete taşımak için bu e-postaya yanıt vermeniz yeterli, birlikte yapalım."
        : "Bu e-postaya ihtiyaçlarınızı kısaca yazarak yanıt verin, birlikte bakalım.",
      cta: next ? `${nxt} paketine geçin` : "Özel paket isteyin",
      mailSubject: "Özel paket talebi",
      sign: "Alex, DeployVera",
      footer: "Bu yalnızca bir bilgilendirme; uygulamanızda hiçbir şey değiştirmedik.",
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
      footer: "This is just a heads-up. We haven't changed anything in your app.",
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
        ? "Wenn Sie upgraden möchten, können Sie den neuen Tarif über den Link buchen. Um Ihre Projekte umzuziehen, antworten Sie einfach auf diese E-Mail, dann erledigen wir das gemeinsam."
        : "Antworten Sie auf diese E-Mail mit einer kurzen Beschreibung Ihres Bedarfs, wir schauen es uns gemeinsam an.",
      cta: next ? `Auf ${nxt} upgraden` : "Individuellen Tarif anfragen",
      mailSubject: "Anfrage individueller Tarif",
      sign: "Alex, DeployVera",
      footer: "Das ist nur ein Hinweis. An Ihrer App haben wir nichts geändert.",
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
        ? "Pour passer à l'offre supérieure, vous pouvez la commander depuis le lien. Pour y déplacer vos projets, répondez simplement à cet e-mail, nous le ferons ensemble."
        : "Répondez à cet e-mail en décrivant brièvement vos besoins, nous regarderons cela ensemble.",
      cta: next ? `Passer à ${nxt}` : "Demander une offre sur mesure",
      mailSubject: "Demande d'offre sur mesure",
      sign: "Alex, DeployVera",
      footer: "C'est une simple information : nous n'avons rien modifié dans votre application.",
    },
    zh: {
      res: reason === "cpu" ? "CPU" : "内存",
      greeting: hi("你好", "，"),
      subject: next ? `${proj || "你的项目"}即将达到资源上限` : `为${proj || "你的项目"}定制套餐`,
      lead: (r) => reason === "ram-takilma"
        ? `${proj || "你的项目"}已达到 ${cur} 套餐的内存上限，因此运行变慢。`
        : `过去 30 分钟内，${proj || "你的项目"}使用了 ${cur} 套餐 ${r} 上限的 80% 以上。`,
      offer: next
        ? `${nxt} 套餐提供 ${cpu} 个 vCPU 和 ${ram} 内存${price ? `，每月 ${price}` : ""}。`
        : `${cur} 是我们最大的套餐。如果你需要更多 CPU、内存或磁盘，我们可以按需为你定制套餐。`,
      help: next
        ? "如需升级，可通过链接购买新套餐。如需将项目迁移到新套餐，直接回复此邮件即可，我们一起完成。"
        : "请回复此邮件简要说明你的需求，我们一起来看看。",
      cta: next ? `升级至 ${nxt}` : "申请定制套餐",
      mailSubject: "定制套餐申请",
      sign: "Alex，DeployVera",
      footer: "这只是一则提醒，我们没有改动你的应用。",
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

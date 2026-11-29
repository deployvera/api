/**
 * Kurucudan kişisel "teşekkür + ömür boyu indirim" e-postası (5 dil). Yönetici MCP `send_upgrade_offer`
 * kurucu onayından sonra gönderir. Düz, kısa, tek bağlantı; yalnızca gerçek veri. Konuda "indirim/%/off" yok
 * (spam filtreleri). Sahte aciliyet YOK; tek sayı kuponun gerçek sınırıdır ("ilk 10 kişi").
 */
import { UPSELL_LANGS, cleanProject, currencyForLang, upsellOrderUrl } from "./upgrade-upsell-copy.js";

export { UPSELL_LANGS as OFFER_LANGS };
/** Kuponun Paddle'daki kullanım sınırı (docs/UPGRADE_DISCOUNT.md: "first 10 customers"). */
export const OFFER_REDEMPTION_LIMIT = 10;
/** Projeye özel build sayısı cümlesi için alt sınır (az sayıyla övünülmez). */
export const MIN_BUILDS_MENTION = 5;
/**
 * Kurucunun gerçek imzası: TEK yerde (metin + HTML), 5 dilde aynı (iki dilli TR · EN). Logo/görsel yok.
 * Marka yeşili: BRAND.md "Lime" #C6F35C. Gövdedeki kapanış yalnızca "Alex"; tam ad yalnız imzada.
 */
export const OFFER_SIGNATURE = {
  name: "Alex Founder",
  role: "Kurucu · Founder, DeployVera",
  email: "founder@deployvera.com",
  domain: "deployvera.com",
  url: "https://deployvera.com",
  tagline: "Uygulamanı Git’ten sabit fiyatla yayınla · Deploy from Git at a flat price.",
  accent: "#C6F35C",
};
export const offerSignatureText = (g = OFFER_SIGNATURE) => {
  return [g.name, g.role, g.email, g.domain, g.tagline].join("\n");
};
/** E-posta uyumlu (tablo + satır içi stil, görselsiz); koyu zemin istemci temasına bırakılır. `esc`: HTML kaçışı; `g`: imza (varsayılan iki dilli). */
export const offerSignatureHtml = (esc, g = OFFER_SIGNATURE) => {
  const f = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:20px 0 0;"><tr>`
    + `<td style="border-left:3px solid ${g.accent};padding:0 0 0 14px;font-family:${f};">`
    + `<div style="font-size:16px;font-weight:700;line-height:1.4;color:#111111;">${esc(g.name)}</div>`
    + `<div style="font-size:14px;line-height:1.5;color:#6b7280;">${esc(g.role)}</div>`
    + `<div style="font-size:14px;line-height:1.5;"><a href="mailto:${esc(g.email)}" style="color:inherit;text-decoration:none;">${esc(g.email)}</a></div>`
    + `<div style="font-size:14px;line-height:1.5;"><a href="${esc(g.url)}" style="color:#3b82f6;text-decoration:none;">${esc(g.domain)}</a></div>`
    + `<div style="font-size:13px;line-height:1.5;color:#6b7280;">${esc(g.tagline)}</div>`
    + `</td></tr></table>`;
};
export const OFFER_WALLS = ["apps", "resources", "none"];

const LOCALE = { tr: "tr-TR", en: "en-US", de: "de-DE", fr: "fr-FR", zh: "zh-CN" };

function money(amount, currency, lang) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Intl.NumberFormat(LOCALE[lang], {
    style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(n);
}

const num = (n, lang) => new Intl.NumberFormat(LOCALE[lang], { maximumFractionDigits: 2 }).format(n);
const list = (items, lang) => new Intl.ListFormat(LOCALE[lang], { style: "long", type: "conjunction" }).format(items);

/** plans.container-basic satırından görünür özellik cümleleri; eksik sayı yazılmaz. */
function starterItems(L, starter) {
  const ram = Number(starter?.memoryMb) > 0 ? Number(starter.memoryMb) / 1024 : null;
  const cpu = Number(starter?.cpu) > 0 ? Number(starter.cpu) : null;
  const apps = Number(starter?.apps) > 0 ? Number(starter.apps) : null;
  const t = {
    en: { ram: (v) => `${num(v, L)} GB RAM`, cpu: (v) => `${num(v, L)} CPU`, apps: (v) => `${v} apps`, domain: "your own domain", deploy: "automatic deploys on every git push" },
    fr: { ram: (v) => `${num(v, L)} Go de RAM`, cpu: (v) => `${num(v, L)} CPU`, apps: (v) => `${v} apps`, domain: "votre propre domaine", deploy: "des déploiements automatiques à chaque git push" },
    zh: { ram: (v) => `${num(v, L)} GB 内存`, cpu: (v) => `${num(v, L)} 个 CPU`, apps: (v) => `${v} 个应用`, domain: "自己的域名", deploy: "每次 git push 自动部署" },
  }[L];
  return [ram && t.ram(ram), cpu && t.cpu(cpu), apps && t.apps(apps), t.domain, t.deploy].filter(Boolean);
}

/**
 * @param {{lang:string, firstName?:string, project?:string, recentBuilds?:number|null, wall?:"apps"|"resources"|"none",
 *   starter?:{memoryMb?:number,cpu?:number,apps?:number}|null,
 *   offer:{active:boolean,code:string|null,percent:number}, monthlyPrice?:number|null, panel:string}} p
 * @returns {{lang:string, subject:string, greeting:string, blocks:string[], url:string}} (son blok "Alex" kapanışıdır; imza ayrıdır)
 */
export function upgradeOfferCopy({ lang, firstName = "", project = "", recentBuilds = null, wall = "none", starter = null, offer, monthlyPrice = null, panel }) {
  const L = UPSELL_LANGS.includes(lang) ? lang : "en";
  const cur = currencyForLang(L);
  const proj = cleanProject(project);
  const builds = Number.isFinite(Number(recentBuilds)) ? Math.trunc(Number(recentBuilds)) : 0;
  const showBuilds = builds >= MIN_BUILDS_MENTION;
  const pct = offer?.percent ?? 50;
  const regular = money(monthlyPrice, cur, L);
  const reduced = monthlyPrice ? money(Number(monthlyPrice) * (1 - pct / 100), cur, L) : null;
  const priceLine = regular && reduced ? `${regular} → ${reduced}` : null;
  const url = upsellOrderUrl({ panel, offer, lang: L });
  const code = offer?.code ?? "";
  const items = list(starterItems(L, starter), L);
  const W = OFFER_WALLS.includes(wall) ? wall : "none";
  const N = OFFER_REDEMPTION_LIMIT;

  const T = {
    tr: {
      subject: proj ? `${proj} için DeployVera'dan küçük bir teşekkür` : "DeployVera'dan küçük bir teşekkür",
      greeting: firstName ? `Merhaba ${firstName},` : "Merhaba,",
      codeLine: `(kod: ${code})`,
    },
    en: {
      subject: proj ? `${proj} on DeployVera: a thank-you from Alex` : "A thank-you from Alex at DeployVera",
      greeting: firstName ? `Hi ${firstName},` : "Hi,",
      intro: `I'm Alex, I build DeployVera. I looked at who is really shipping on it this month, and you're near the top${proj && showBuilds ? `: ${proj} has been deployed ${builds} times in the last 30 days` : showBuilds ? `: you deployed ${builds} times in the last 30 days` : ""}. Thank you, that's exactly what we built it for.`,
      wallApps: "I also noticed you've reached the free plan's one-app limit. ",
      wallRes: `I also noticed ${proj || "your app"} is pushing against the free plan's memory and CPU limits. `,
      linkLead: "Upgrade with the discount already applied:",
      codeLine: `(code: ${code})`,
    },
    de: {
      subject: proj ? `${proj} auf DeployVera: ein Dankeschön von Alex` : "Ein Dankeschön von Alex bei DeployVera",
      greeting: firstName ? `Hallo ${firstName},` : "Hallo,",
      codeLine: `(Code: ${code})`,
    },
    fr: {
      subject: proj ? `${proj} sur DeployVera : un merci de Alex` : "Un merci de Alex, de DeployVera",
      greeting: firstName ? `Bonjour ${firstName},` : "Bonjour,",
      wallApps: "J'ai aussi remarqué que vous avez atteint la limite d'une seule app de l'offre gratuite. ",
      wallRes: `J'ai aussi remarqué que ${proj || "votre app"} atteint les limites de mémoire et de CPU de l'offre gratuite. `,
      codeLine: `(code : ${code})`,
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
      wallApps: "我还注意到你已经用满了免费套餐的 1 个应用额度。",
      linkLead: "已应用折扣的升级链接：",
      codeLine: `（折扣码：${code}）`,
    },
  }[L];

  const wallText = W === "apps" ? T.wallApps : W === "resources" ? T.wallRes : "";
  return {
    lang: L,
    subject: T.subject,
    greeting: T.greeting,
    blocks: [
      T.intro,
      `${wallText}${T.plan}`,
      T.offer,
      `${T.linkLead}\n${url}${code ? `\n${T.codeLine}` : ""}`,
      T.help,
      "Alex",
    ],
    url,
  };
}

/** Düz metin gövdesi (abonelik altbilgisini mailer ekler). */
export function upgradeOfferText(copy) {
  return `${[copy.greeting, ...copy.blocks].join("\n\n")}\n\n${offerSignatureText()}`;
}

/** Ek postanın "Re: " konusu. Saklı ilk konu varsa o (çift "Re:" olmaz), yoksa ilk postanın konusu yeniden hesaplanır. */
export function followupSubject({ lang, project = "", initialSubject = "" }) {
  const base = String(initialSubject ?? "").replace(/[\r\n]+/g, " ").trim()
    || upgradeOfferCopy({ lang, project, offer: { active: false, code: null, percent: 50 }, panel: "https://deployvera.com" }).subject;
  return /^re:\s/i.test(base) ? base : `Re: ${base}`;
}

/**
 * Ek posta (stage "followup"): ilk postaya yanıt zinciri. Kısa, yeni bir somut bilgi (kendi alan adı + otomatik dağıtım),
 * "bu tekliften son e-posta" sözü. Kupon etkinse indirim bağlantılı sürüm, değilse ("kullanıldı") bağlantısız sürüm.
 * @returns {{lang:string, subject:string, greeting:string, blocks:string[], url:string, variant:"offer"|"used_up"}}
 */
export function upgradeOfferFollowupCopy({ lang, firstName = "", project = "", initialSubject = "", offer, panel }) {
  const L = UPSELL_LANGS.includes(lang) ? lang : "en";
  const proj = cleanProject(project);
  const active = Boolean(offer?.active && offer?.code);
  const pct = offer?.percent ?? 50;
  const N = OFFER_REDEMPTION_LIMIT;
  const url = active ? upsellOrderUrl({ panel, offer, lang: L }) : "";

  const T = {
    tr: {
      greeting: firstName ? `Merhaba ${firstName},` : "Merhaba,",
      offer: `Ömür boyu %${pct} indirim kodu ilk ${N} müşteriyle sınırlı ve hâlâ geçerli:`,
    },
    en: {
      greeting: firstName ? `Hi ${firstName},` : "Hi,",
      lead: "A quick follow-up to my note from a few days ago, in case it got buried.",
      leadUsed: "A quick follow-up to my note from a few days ago. The launch discount has been claimed, but my other offer still stands.",
      tipUsed: `If you want ${proj || "your app"} on your own domain with auto-deploy, reply and I'll set it up with you in 15 minutes.`,
      closing: "If now isn't the right time, no problem at all. This is the last email you'll get from me about this offer. And if something about DeployVera is getting in your way, a one-line reply tells me what to fix.",
      closingUsed: "And if something about DeployVera is getting in your way, a one-line reply tells me what to fix.",
    },
    de: {
      greeting: firstName ? `Hallo ${firstName},` : "Hallo,",
      lead: "Eine kurze Ergänzung zu meiner Nachricht von vor ein paar Tagen, falls sie untergegangen ist.",
      leadUsed: "Eine kurze Ergänzung zu meiner Nachricht von vor ein paar Tagen. Der Startrabatt ist vergeben, mein anderes Angebot gilt aber weiterhin.",
    },
    fr: {
      greeting: firstName ? `Bonjour ${firstName},` : "Bonjour,",
      lead: "Un petit complément à mon message d’il y a quelques jours, au cas où il se serait perdu dans votre boîte de réception.",
      tipUsed: `Si vous souhaitez ${proj || "votre app"} sur votre propre domaine avec déploiement automatique, répondez et nous le configurerons ensemble en 15 minutes.`,
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
      leadUsed: "补充一下我几天前发的邮件。首发折扣已被领完，但我的另一个提议依然有效。",
      tipUsed: `如果你想让${proj || "你的应用"}使用自己的域名并自动部署，直接回复，我们用 15 分钟一起配置。`,
      offer: `终身 ${pct}% 折扣码在名额用完之前仍然有效（仅限前 ${N} 位客户）：`,
    },
  }[L];

  return {
    lang: L,
    subject: followupSubject({ lang: L, project, initialSubject }),
    greeting: T.greeting,
    blocks: active
      ? [T.lead, T.tip, `${T.offer}\n${url}`, T.closing, "Alex"]
      : [T.leadUsed, T.tipUsed, T.closingUsed, "Alex"],
    url,
    variant: active ? "offer" : "used_up",
  };
}

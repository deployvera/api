/**
 * Haftalık "uygulaman bu hafta" e-postası metinleri (5 dil). Kullanıcının KENDİ başarısı hakkındadır.
 * İlkeler (upgrade-upsell-copy.js ile aynı): sahte kıtlık/geri sayım/kullanıcı sayısı yok; yalnız ölçülmüş sayılar;
 * ücretsiz plan için sonda TEK sakin satır (özel alan adı Studio'da), fiyat yalnız plans tablosundan gelirse yazılır.
 * Ziyaretçi = uç trafiğinde başarılı (2xx/3xx) yanıt alan benzersiz IP (bot ayrımı yoktur: sayılar kabaca okunmalıdır).
 * Çalışma süresi/olay ölçümü olmadığı için e-postada yer almaz (yer tutucu: VISITOR/UPTIME hook'ları için weekly-digest.js).
 */
import { currencyForLang, upsellOrderUrl, cleanProject } from "./upgrade-upsell-copy.js";

export const DIGEST_LANGS = ["tr", "en", "de", "fr", "zh"];
const LOCALE = { tr: "tr-TR", en: "en-US", de: "de-DE", fr: "fr-FR", zh: "zh-CN" };

/** ISO 8601 hafta anahtarı, ör. 2026-W50 (UTC). */
export function isoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function money(amount, lang) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Intl.NumberFormat(LOCALE[lang], {
    style: "currency", currency: currencyForLang(lang),
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2,
  }).format(n);
}

/** Proje satırı: adres + yalnız anlamlı sayılar. Boş (ziyaretçi 0, deploy 0) proje satır üretmez. */
export function projectActivity(row) {
  const visitors = Number(row.visitors_this) || 0;
  const prev = Number(row.visitors_prev) || 0;
  const deploys = Number(row.deploys_this) || 0;
  return { visitors, prev, deploys, first: row.first_visitors === true && visitors > 0 };
}

export function projectUrl(row) {
  const host = row.custom_domain || row.live_domain;
  return host ? `https://${host}` : null;
}

/** Hiç ziyaretçi ve hiç başarılı deploy yoksa özet gönderilmez (etkin olmayan kullanıcı rahatsız edilmez). */
export function digestHasActivity(rows) {
  return rows.some((r) => {
    const a = projectActivity(r);
    return a.visitors > 0 || a.deploys > 0;
  });
}

const T = {
  tr: {
    hi: (n) => (n ? `Merhaba ${n},` : "Merhaba,"),
    subjectOne: (p) => `${p} bu hafta`,
    subjectMany: "Uygulamalarınız bu hafta",
    subjectFirst: (p) => `${p} ilk ziyaretçilerini aldı`,
    intro: "Canlıdaki uygulamanızın son 7 günü:",
    first: (n, f) => `Uygulamanız ilk ziyaretçilerini aldı: ${f(n)} kişi.`,
    visitors: (n, prev, f) => `${f(n)} ziyaretçi${prev > 0 ? ` (geçen hafta ${f(prev)})` : ""}`,
    deploys: (n, f) => `${f(n)} başarılı dağıtım`,
    note: "Ziyaretçi sayısı, adrese başarılı yanıt alan benzersiz IP adreslerinden hesaplanır.",
    upsell: (price) => `Not: Studio planında kendi alan adınızı bağlayabilirsiniz${price ? ` (aylık ${price}, ödeme ekranındaki tutar geçerlidir)` : ""}.`,
    sign: "Alex, DeployVera",
    footer: "Canlı bir projeniz olduğu için haftada en fazla bir kez bu özeti alırsınız. Etkinlik yoksa e-posta gönderilmez.",
    unsubscribe: "Bu tür e-postaları almak istemiyorum",
    cta: "Projeyi açın",
  },
  en: {
    hi: (n) => (n ? `Hi ${n},` : "Hi,"),
    subjectOne: (p) => `${p} this week`,
    subjectMany: "Your apps this week",
    subjectFirst: (p) => `${p} got its first visitors`,
    intro: "Your live app over the last 7 days:",
    first: (n, f) => `Your app got its first visitors: ${f(n)}.`,
    visitors: (n, prev, f) => `${f(n)} ${n === 1 ? "visitor" : "visitors"}${prev > 0 ? ` (last week ${f(prev)})` : ""}`,
    deploys: (n, f) => `${f(n)} successful ${n === 1 ? "deploy" : "deploys"}`,
    note: "Visitors are counted as unique IP addresses that received a successful response.",
    upsell: (price) => `By the way, you can use your own domain on Studio${price ? ` (${price} per month; the amount shown at checkout applies)` : ""}.`,
    sign: "Alex, DeployVera",
    footer: "You get this at most once a week because you have a live project. In quiet weeks we don't send it.",
    unsubscribe: "Unsubscribe from these e-mails",
    cta: "Open project",
  },
  de: {
    hi: (n) => (n ? `Hallo ${n},` : "Hallo,"),
    subjectOne: (p) => `${p} diese Woche`,
    subjectMany: "Ihre Apps diese Woche",
    subjectFirst: (p) => `${p} hat die ersten Besucher`,
    intro: "So lief Ihre App in den letzten 7 Tagen:",
    first: (n, f) => `Ihre App hat ihre ersten Besucher bekommen: ${f(n)}.`,
    visitors: (n, prev, f) => `${f(n)} Besucher${prev > 0 ? ` (letzte Woche ${f(prev)})` : ""}`,
    deploys: (n, f) => `${f(n)} erfolgreiche${n === 1 ? "s Deployment" : " Deployments"}`,
    note: "Besucher sind eindeutige IP-Adressen, die eine erfolgreiche Antwort erhalten haben.",
    upsell: (price) => `Mit Studio können Sie übrigens Ihre eigene Domain verbinden${price ? ` (${price} pro Monat; maßgeblich ist der Betrag im Bezahlfenster)` : ""}.`,
    sign: "Alex, DeployVera",
    footer: "Sie erhalten das höchstens einmal pro Woche, weil Sie ein Live-Projekt haben. Ohne Aktivität wird nichts gesendet.",
    unsubscribe: "Diese E-Mails abbestellen",
    cta: "Projekt öffnen",
  },
  fr: {
    hi: (n) => (n ? `Bonjour ${n},` : "Bonjour,"),
    subjectOne: (p) => `${p} cette semaine`,
    subjectMany: "Vos applications cette semaine",
    subjectFirst: (p) => `${p} a reçu ses premiers visiteurs`,
    intro: "Les 7 derniers jours de votre application en ligne :",
    first: (n, f) => `Votre application a reçu ses premiers visiteurs : ${f(n)}.`,
    visitors: (n, prev, f) => `${f(n)} ${n > 1 ? "visiteurs" : "visiteur"}${prev > 0 ? ` (semaine dernière : ${f(prev)})` : ""}`,
    deploys: (n, f) => `${f(n)} ${n > 1 ? "déploiements réussis" : "déploiement réussi"}`,
    note: "Les visiteurs correspondent aux adresses IP uniques ayant reçu une réponse réussie.",
    upsell: (price) => `Au passage, Studio permet d'utiliser votre propre domaine${price ? ` (${price} par mois ; le montant affiché au paiement fait foi)` : ""}.`,
    sign: "Alex, DeployVera",
    footer: "Vous recevez ce récapitulatif au plus une fois par semaine, car vous avez un projet en ligne. Sans activité, aucun e-mail n'est envoyé.",
    unsubscribe: "Se désabonner de ces e-mails",
    cta: "Ouvrir le projet",
  },
  zh: {
    hi: (n) => (n ? `你好 ${n}，` : "你好，"),
    subjectOne: (p) => `${p} 本周概览`,
    subjectMany: "你的应用本周概览",
    subjectFirst: (p) => `${p} 迎来了第一批访客`,
    intro: "你的在线应用最近 7 天：",
    first: (n, f) => `你的应用迎来了第一批访客：${f(n)} 人。`,
    visitors: (n, prev, f) => `${f(n)} 位访客${prev > 0 ? `（上周 ${f(prev)}）` : ""}`,
    deploys: (n, f) => `${f(n)} 次成功部署`,
    note: "访客按收到成功响应的独立 IP 地址统计。",
    upsell: (price) => `另外，升级到 Studio 就可以绑定自己的域名${price ? `（每月 ${price}，以结算页面显示金额为准）` : ""}。`,
    sign: "Alex, DeployVera",
    footer: "你有正在运行的项目，所以每周最多收到一次这份小结；没有动静的时候不发。",
    unsubscribe: "取消订阅这些邮件",
    cta: "打开项目",
  },
};

/**
 * @param {{lang:string, firstName?:string, rows:object[], free?:boolean, monthlyPrice?:number|null, panel:string}} p
 * @returns {{lang:string, subject:string, greeting:string, intro:string, projects:{name:string,url:string|null,lines:string[]}[],
 *   note:string, upsell:{text:string,url:string}|null, sign:string, footer:string, unsubscribe:string, cta:string, firstVisitorIds:string[]}}
 */
export function weeklyDigestCopy({ lang, firstName = "", rows, free = false, monthlyPrice = null, panel }) {
  const L = DIGEST_LANGS.includes(lang) ? lang : "en";
  const t = T[L];
  const nf = new Intl.NumberFormat(LOCALE[L]);
  const projects = [];
  const firstVisitorIds = [];
  for (const row of rows) {
    const a = projectActivity(row);
    if (a.visitors === 0 && a.deploys === 0) continue;
    const lines = [];
    if (a.first) {
      lines.push(t.first(a.visitors, nf.format));
      firstVisitorIds.push(row.deployment_id);
    } else if (a.visitors > 0) {
      lines.push(t.visitors(a.visitors, a.prev, nf.format));
    }
    if (a.deploys > 0) lines.push(t.deploys(a.deploys, nf.format));
    projects.push({ name: cleanProject(row.project_name) || "App", url: projectUrl(row), lines });
  }
  const subject = projects.length === 1
    ? (firstVisitorIds.length ? t.subjectFirst(projects[0].name) : t.subjectOne(projects[0].name))
    : t.subjectMany;
  const hasCustomDomain = rows.some((r) => r.custom_domain);
  const price = money(monthlyPrice, L);
  const upsell = free && !hasCustomDomain
    ? { text: t.upsell(price), url: upsellOrderUrl({ panel, offer: null, lang: L }) }
    : null;
  return {
    lang: L, subject, greeting: t.hi(firstName), intro: t.intro, projects,
    note: t.note, upsell, sign: t.sign, footer: t.footer, unsubscribe: t.unsubscribe, cta: t.cta, firstVisitorIds,
  };
}

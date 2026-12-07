/**
 * Deneme bitmeden önce giden "değer özeti" e-postası metinleri (5 dil x 2 aşama: days4, days1).
 * İlkeler (upgrade-upsell-copy.js ile aynı): kişisel, kısa, tek bağlantı; yalnızca doğrulanabilir ifadeler.
 * Sahte kıtlık/geri sayım/kullanıcı sayısı/indirim sözü YOK. İndirim bilerek eklenmez: kurucu kuponu yenileme
 * faturalarında uygulanmaz (paddle-billing.js eligibleForFounder), yani verilemeyecek bir söz olurdu.
 * Ziyaretçi sayısı yok: güvenilir bir proje bazlı ziyaretçi ölçüsü bulunmuyor.
 * "Hiçbir şey yapmazsan" cümlesi koddaki gerçek davranışı anlatır: ödenmeyen deneme hizmeti askıya alınır, uygulamalar
 * durdurulur (silinmez); fatura ödenince hizmet yeniden açılır (db/030, billing-cron.js suspendExpiredTrials).
 */
import { UPSELL_LANGS, cleanProject, dateText, money } from "./upgrade-upsell-copy.js";

export const TRIAL_END_LANGS = UPSELL_LANGS;
export const TRIAL_END_STAGES = ["days4", "days1"];

/** Tek bir adres/ad satırını e-posta metni için temizler. */
function cleanUrl(value) {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f<>\s]/g, "").slice(0, 200);
  return /^https:\/\/[^/]+/i.test(text) ? text : null;
}

/**
 * @param {{lang:string, stage:string, firstName?:string, apps?:Array<{name:string,url?:string|null}>, totalApps?:number,
 *   deploys?:number, endsAt?:string|Date|null, monthlyPrice?:number|null, currency?:string, hasInvoice?:boolean}} p
 */
export function trialEndValueCopy({
  lang, stage, firstName = "", apps = [], totalApps = null, deploys = 0, endsAt = null,
  monthlyPrice = null, currency = "USD", hasInvoice = false,
}) {
  const L = TRIAL_END_LANGS.includes(lang) ? lang : "en";
  const S = TRIAL_END_STAGES.includes(stage) ? stage : "days4";
  const list = (Array.isArray(apps) ? apps : [])
    .map((a) => ({ name: cleanProject(a?.name), url: cleanUrl(a?.url) }))
    .filter((a) => a.name);
  const total = Number.isFinite(Number(totalApps)) ? Math.max(Number(totalApps), list.length) : list.length;
  const more = Math.max(0, total - list.length);
  const ends = endsAt ? dateText(endsAt instanceof Date ? endsAt.toISOString() : endsAt, L) : null;
  const price = money(monthlyPrice, currency, L);
  const n = Math.max(0, Math.floor(Number(deploys) || 0));
  const one = list.length === 1 ? list[0].name : "";
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);

  const T = {
    tr: {
      greeting: hi("Merhaba", ","),
      subject: S === "days1"
      lead: S === "days1"
      appsHeading: "",
      private: "özel erişim",
      moreApps: `ve ${more} uygulama daha`,
      deploys: `Deneme boyunca başarılı dağıtım: ${n}`,
      invoice: hasInvoice
      sign: "Alex, DeployVera",
    },
    en: {
      greeting: hi("Hi", ","),
      subject: S === "days1"
        ? "Less than 24 hours left in your trial"
      lead: S === "days1"
      appsHeading: "",
      private: "private access",
      moreApps: `and ${more} more`,
      deploys: `Successful deploys during the trial: ${n}`,
      invoice: hasInvoice
      consequence: "If you do nothing: once the trial is over and the renewal invoice is unpaid, your service is suspended and your apps are stopped. Your apps, settings and databases are not deleted; when you pay the invoice the service reopens and you can start your apps from the panel.",
      help: "If you get stuck, just reply to this email.",
      cta: hasInvoice ? "Pay the invoice and continue" : "Go to my invoices",
      sign: "Alex, DeployVera",
    },
    de: {
      greeting: hi("Hallo", ","),
      subject: S === "days1"
      lead: S === "days1"
      appsHeading: "",
      private: "privater Zugriff",
      moreApps: `und ${more} weitere`,
      deploys: `Erfolgreiche Deployments im Test: ${n}`,
      invoice: hasInvoice
      cta: hasInvoice ? "Rechnung bezahlen und weitermachen" : "Zu meinen Rechnungen",
      sign: "Alex, DeployVera",
    },
    fr: {
      greeting: hi("Bonjour", ","),
      subject: S === "days1"
        : (one ? `Votre essai pour ${one} se termine ${ends ? `le ${ends}` : "bientôt"}` : `Votre essai se termine ${ends ? `le ${ends}` : "bientôt"}`),
      lead: S === "days1"
        ? `Votre essai se termine ${ends ? `le ${ends}` : "bientôt"}. Voici ce que vous avez mis en ligne :`
        : `Votre essai se termine ${ends ? `le ${ends}` : "bientôt"}. Voici ce que vous avez mis en ligne jusqu'ici :`,
      appsHeading: "",
      private: "accès privé",
      moreApps: `et ${more} autre(s)`,
      deploys: `Déploiements réussis pendant l'essai : ${n}`,
      invoice: hasInvoice
      help: "En cas de blocage, répondez simplement à cet e-mail.",
      cta: hasInvoice ? "Régler la facture et continuer" : "Voir mes factures",
      sign: "Alex, DeployVera",
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
      subject: S === "days1"
        : (one ? `${one} 的试用期将于 ${ends ?? "不久后"} 结束` : `你的试用期将于 ${ends ?? "不久后"} 结束`),
      lead: S === "days1"
      appsHeading: "",
      private: "私有访问",
      moreApps: `以及另外 ${more} 个`,
      deploys: `试用期间成功部署次数：${n}`,
      invoice: hasInvoice
        ? "你的续费账单已生成；通过下方链接支付即可继续使用同一服务。"
        : "续费账单会在试用结束前出现在你的账单页面；支付后可继续使用同一服务。",
      help: "遇到问题，直接回复此邮件即可。",
      cta: hasInvoice ? "支付账单并继续" : "前往我的账单",
      sign: "Alex，DeployVera",
    },
  }[L];

  if (more > 0) appLines.push(T.moreApps);
  return { ...T, lang: L, stage: S, appLines };
}

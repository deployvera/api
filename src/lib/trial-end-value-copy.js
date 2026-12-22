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
  const trEnds = ends ? `${ends} tarihinde` : "yakında";

  const T = {
    tr: {
      greeting: hi("Merhaba", ","),
      subject: S === "days1"
        ? "Deneme sürenizin bitmesine 24 saatten az kaldı"
        : (one ? `${one} için deneme süreniz ${trEnds} bitiyor` : `Deneme süreniz ${trEnds} bitiyor`),
      lead: S === "days1"
        ? `Deneme süreniz ${trEnds} sona eriyor. Deneme boyunca yayına aldıklarınız:`
        : `Deneme süreniz ${trEnds} sona eriyor. Şu ana kadar yayına aldıklarınız:`,
      appsHeading: "",
      private: "özel erişim",
      moreApps: `ve ${more} uygulama daha`,
      deploys: `Deneme boyunca başarılı dağıtım: ${n}`,
      price: price ? `Studio aylık ${price}. Ödeme ekranında gösterilen tutar geçerlidir.` : "",
      invoice: hasInvoice
        ? "Yenileme faturanız hazır; aşağıdaki bağlantıdan ödeyip aynı hizmetle devam edebilirsiniz."
        : "Yenileme faturası, bitişten önce Faturalar sayfanıza düşer; ödeyerek aynı hizmetle devam edebilirsiniz.",
      consequence: "Bir şey yapmazsanız: süre bittiğinde yenileme faturası hâlâ ödenmemişse hizmetiniz askıya alınır ve uygulamalarınız durdurulur. Uygulamalarınız, ayarlarınız ve veritabanlarınız silinmez; faturayı ödediğinizde hizmet yeniden açılır ve uygulamalarınızı panelden başlatabilirsiniz.",
      help: "Takılırsanız bu e-postaya yanıt vermeniz yeterli.",
      cta: hasInvoice ? "Faturayı ödeyin ve devam edin" : "Faturalarıma git",
      sign: "Alex, DeployVera",
    },
    en: {
      greeting: hi("Hi", ","),
      subject: S === "days1"
        ? "Less than 24 hours left in your trial"
        : (one ? `Your trial for ${one} ends ${ends ? `on ${ends}` : "soon"}` : `Your trial ends ${ends ? `on ${ends}` : "soon"}`),
      lead: S === "days1"
        ? `Your trial ends ${ends ? `on ${ends}` : "soon"}. Here is what you have live:`
        : `Your trial ends ${ends ? `on ${ends}` : "soon"}. Here is what you have put live so far:`,
      appsHeading: "",
      private: "private access",
      moreApps: `and ${more} more`,
      deploys: `Successful deploys during the trial: ${n}`,
      price: price ? `Studio per month: ${price}. The amount shown at checkout applies.` : "",
      invoice: hasInvoice
        ? "Your renewal invoice is ready. Pay it from the link below and your service carries on as it is."
        : "The renewal invoice appears on your Invoices page before the trial ends. Pay it and your service carries on.",
      consequence: "If you do nothing: once the trial is over and the renewal invoice is unpaid, your service is suspended and your apps are stopped. Your apps, settings and databases are not deleted; when you pay the invoice the service reopens and you can start your apps from the panel.",
      help: "If you get stuck, just reply to this email.",
      cta: hasInvoice ? "Pay the invoice and continue" : "Go to my invoices",
      sign: "Alex, DeployVera",
    },
    de: {
      greeting: hi("Hallo", ","),
      subject: S === "days1"
        ? "Ihr Test endet in weniger als 24 Stunden"
        : (one ? `Ihr Test für ${one} endet ${ends ? `am ${ends}` : "bald"}` : `Ihr Test endet ${ends ? `am ${ends}` : "bald"}`),
      lead: S === "days1"
        ? `Ihr Test endet ${ends ? `am ${ends}` : "bald"}. Das läuft derzeit bei Ihnen:`
        : `Ihr Test endet ${ends ? `am ${ends}` : "bald"}. Das haben Sie bisher online gestellt:`,
      appsHeading: "",
      private: "privater Zugriff",
      moreApps: `und ${more} weitere`,
      deploys: `Erfolgreiche Deployments im Test: ${n}`,
      price: price ? `Studio pro Monat: ${price}. Maßgeblich ist der Betrag im Bezahlfenster.` : "",
      invoice: hasInvoice
        ? "Ihre Verlängerungsrechnung liegt bereit. Bezahlen Sie sie über den Link unten, dann läuft Ihr Dienst einfach weiter."
        : "Die Verlängerungsrechnung erscheint vor Testende auf Ihrer Rechnungsseite. Wenn Sie sie bezahlen, läuft Ihr Dienst weiter.",
      consequence: "Wenn Sie nichts tun: Ist der Test vorbei und die Verlängerungsrechnung unbezahlt, wird Ihr Dienst ausgesetzt und Ihre Apps werden gestoppt. Apps, Einstellungen und Datenbanken werden nicht gelöscht; nach Zahlung der Rechnung wird der Dienst wieder freigeschaltet und Sie starten Ihre Apps im Panel.",
      help: "Wenn Sie nicht weiterkommen, antworten Sie einfach auf diese E-Mail.",
      cta: hasInvoice ? "Rechnung bezahlen und weitermachen" : "Zu meinen Rechnungen",
      sign: "Alex, DeployVera",
    },
    fr: {
      greeting: hi("Bonjour", ","),
      subject: S === "days1"
        ? "Votre essai se termine dans moins de 24 heures"
        : (one ? `Votre essai pour ${one} se termine ${ends ? `le ${ends}` : "bientôt"}` : `Votre essai se termine ${ends ? `le ${ends}` : "bientôt"}`),
      lead: S === "days1"
        ? `Votre essai se termine ${ends ? `le ${ends}` : "bientôt"}. Voici ce que vous avez mis en ligne :`
        : `Votre essai se termine ${ends ? `le ${ends}` : "bientôt"}. Voici ce que vous avez mis en ligne jusqu'ici :`,
      appsHeading: "",
      private: "accès privé",
      moreApps: `et ${more} autre(s)`,
      deploys: `Déploiements réussis pendant l'essai : ${n}`,
      price: price ? `Studio par mois : ${price}. Le montant affiché au paiement fait foi.` : "",
      invoice: hasInvoice
        ? "Votre facture de renouvellement est prête ; réglez-la depuis le lien ci-dessous pour garder votre service tel quel."
        : "La facture de renouvellement apparaît sur votre page Factures avant la fin de l'essai ; il suffit de la régler pour garder votre service.",
      consequence: "Si vous ne faites rien : une fois l'essai terminé et la facture de renouvellement impayée, votre service est suspendu et vos applications sont arrêtées. Vos applications, réglages et bases de données ne sont pas supprimés ; dès que vous réglez la facture, le service est rétabli et vous relancez vos applications depuis le panneau.",
      help: "En cas de blocage, répondez simplement à cet e-mail.",
      cta: hasInvoice ? "Régler la facture et continuer" : "Voir mes factures",
      sign: "Alex, DeployVera",
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
      subject: S === "days1"
        ? "试用期还剩不到 24 小时"
        : (one ? `${one} 的试用期将于 ${ends ?? "不久后"} 结束` : `你的试用期将于 ${ends ?? "不久后"} 结束`),
      lead: S === "days1"
        ? `你的试用期将于 ${ends ?? "不久后"} 结束。试用期间你上线了这些：`
        : `你的试用期将于 ${ends ?? "不久后"} 结束。到目前为止你上线了这些：`,
      appsHeading: "",
      private: "私有访问",
      moreApps: `以及另外 ${more} 个`,
      deploys: `试用期间成功部署次数：${n}`,
      price: price ? `Studio 每月：${price}。以结账页面显示的金额为准。` : "",
      invoice: hasInvoice
        ? "你的续费账单已生成；通过下方链接支付即可继续使用同一服务。"
        : "续费账单会在试用结束前出现在你的账单页面；支付后可继续使用同一服务。",
      consequence: "如果什么都不做：试用结束时续费账单还没支付的话，服务会暂停，应用会停止运行。你的应用、设置和数据库都会保留，不会删除；账单付清后服务恢复，你可以在面板里重新启动应用。",
      help: "遇到问题，直接回复此邮件即可。",
      cta: hasInvoice ? "支付账单并继续" : "前往我的账单",
      sign: "Alex，DeployVera",
    },
  }[L];

  const appLines = list.map((a) => `${a.name}: ${a.url ?? T.private}`);
  if (more > 0) appLines.push(T.moreApps);
  return { ...T, lang: L, stage: S, appLines };
}

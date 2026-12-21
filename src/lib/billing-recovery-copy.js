/**
 * Ödemesi tamamlanmayan müşteriye giden kurtarma e-postaları (db/238, billing-notices.js): 5 dil x 4 bildirim.
 *   RECOVERY_INITIAL_1  ilk sipariş, ödeme yaklaşık 1 saattir yok: "yardım edelim mi?"
 *   RECOVERY_INITIAL_2  yaklaşık 24 saat: siparişin içeriği + ilk kurulumu birlikte yapma teklifi
 *   RECOVERY_INITIAL_3  son nazik not: siparişin gerçek iptal zamanı
 *   RENEWAL_HELPER      yenileme faturası henüz ödenmedi (nötr); kayıtlı başarısız girişim varsa kart sorunu olabilir; gerçek askıya alma tarihi
 *
 * İlkeler (trial-end-value-copy.js / upgrade-upsell-copy.js ile aynı): kişisel, kısa, tek bağlantı; yalnız doğrulanabilir ifadeler.
 * İzin verilen: net sonraki adım, kaybın gerçek sonucu (iptal / askıya alma), karşılıklılık ("ilk kurulumu birlikte yapalım"),
 * sürtünme azaltma (havale/EFT, kart bağlantısı), doğrudan yanıt. YOK: sahte kıtlık, uydurma son tarih, uydurma indirim, uydurma
 * kullanıcı sayısı. Tek son tarih, faturadaki gerçek vadedir (INITIAL: sipariş iptali; RENEWAL: askıya alma).
 * Türkçe "siz" kullanır (fatura şablonlarıyla aynı), sıcak ve kısa. Yenileme e-postası varsayılan olarak NÖTR söyler ("henüz ödenmedi");
 * "kartla ilgili sorun olabilir" yalnız kart ödemesi açıkken VE kayıtlı bir başarısız girişim varken yazılır (ödeme denenmediyse iddia edilmez).
 */
import { UPSELL_LANGS, cleanProject, money } from "./upgrade-upsell-copy.js";

export const RECOVERY_LANGS = UPSELL_LANGS;
export const RECOVERY_NOTICES = ["RECOVERY_INITIAL_1", "RECOVERY_INITIAL_2", "RECOVERY_INITIAL_3", "RENEWAL_HELPER"];

const LOCALE = { tr: "tr-TR", en: "en-GB", de: "de-DE", fr: "fr-FR", zh: "zh-CN" };

/** "14 Aralık 2026 14:30" biçimi (Türkiye saati): son tarihin saatini de gösterir, çünkü iptal/askıya alma o anda olur. */
export function dateTimeText(value, lang) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(LOCALE[lang] ?? LOCALE.en, { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Istanbul" }).format(date);
}

export function dateOnlyText(value, lang) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(LOCALE[lang] ?? LOCALE.en, { dateStyle: "long", timeZone: "Europe/Istanbul" }).format(date);
}

const gb = (mb) => {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return null;
  const v = n / 1024;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};

/** Plan kaynaklarını tek satıra çevirir; bilinmeyen alan atlanır (uydurma yok). */
function planLine({ cpu, memoryMb, diskGb }, lang) {
  const parts = [];
  const c = Number(cpu);
  if (Number.isFinite(c) && c > 0) parts.push(`${Number.isInteger(c) ? c : c.toFixed(1)} vCPU`);
  const ram = gb(memoryMb);
  if (ram) parts.push(lang === "zh" ? `${ram} GB 内存` : `${ram} GB RAM`);
  const d = Number(diskGb);
  if (Number.isFinite(d) && d > 0) parts.push(lang === "zh" ? `${d} GB 磁盘` : `${d} GB ${lang === "de" ? "Speicher" : lang === "fr" ? "de disque" : "disk"}`);
  return parts.join(" · ");
}

/**
 * @param {{lang:string, notice:string, firstName?:string, number:string, plan?:string, cpu?:number|string, memoryMb?:number,
 *   diskGb?:number, apps?:number, total?:number|string, currency?:string, dueAt?:string|Date, periodStart?:string|Date,
 *   cardEnabled?:boolean, paymentFailure?:boolean}} p  paymentFailure: kayıtlı başarısız ödeme girişimi / Paddle past_due var mı
 * @returns {{lang:string, subject:string, greeting:string, lead:string, facts:string[], paras:string[], cta:string, sign:string}}
 */
export function recoveryCopy({
  lang, notice, firstName = "", number = "", plan = "", cpu = null, memoryMb = null, diskGb = null, apps = null,
  total = null, currency = "TRY", dueAt = null, periodStart = null, cardEnabled = false, paymentFailure = false,
}) {
  const L = RECOVERY_LANGS.includes(lang) ? lang : "en";
  const N = RECOVERY_NOTICES.includes(notice) ? notice : "RECOVERY_INITIAL_1";
  const name = cleanProject(plan) || "DeployVera";
  const amount = money(total, String(currency || "TRY").trim().toUpperCase(), L) ?? "";
  const due = dateTimeText(dueAt, L);
  const periodEnd = dateOnlyText(periodStart, L);
  const resources = planLine({ cpu, memoryMb, diskGb }, L);
  const appCount = Number(apps);
  const hi = (a) => (firstName ? `${a} ${firstName},` : `${a},`);

  const T = {
    tr: {
      greeting: hi("Merhaba"),
      RECOVERY_INITIAL_1: {
        subject: "Ödemeniz tamamlanmadı, yardım edelim mi?",
        lead: `${name} siparişiniz için ${number} numaralı fatura${amount ? ` (${amount})` : ""} hâlâ ödenmemiş görünüyor. Ödeme sırasında bir yerde takıldıysanız ya da hata aldıysanız bu e-postayı yanıtlayın, birlikte bakalım.`,
      },
      RECOVERY_INITIAL_2: {
        subject: `${name} siparişiniz hazır, ödeme bekliyor`,
        lead: "Siparişinizde şunlar var:",
        extra: "İsterseniz ödemeden sonra ilk kurulumu birlikte yapalım: depoyu bağlama, ortam değişkenleri, alan adı. Bu e-postayı yanıtlamanız yeterli.",
      },
      RECOVERY_INITIAL_3: {
        subject: due ? `Siparişiniz ${due} tarihinde iptal edilecek` : "Siparişiniz yakında iptal edilecek",
        lead: `${number} numaralı fatura ödenmezse siparişiniz otomatik iptal edilir; yeniden denemek isterseniz yeni bir sipariş vermeniz gerekir. Vazgeçtiyseniz bir şey yapmanız gerekmez. Hâlâ istiyorsanız faturayı ödemeniz yeterli.`,
        extra: "Aklınıza takılan bir şey varsa (fiyat, ödeme yöntemi, kurulum) bu e-postayı yanıtlayın, ben okuyorum.",
      },
      RENEWAL_HELPER: {
        subject: "Yenileme faturanız henüz ödenmedi",
        lead: `${name} döneminiz${periodEnd ? ` (${periodEnd})` : ""} sona erdi ve ${number} numaralı yenileme faturası${amount ? ` (${amount})` : ""} henüz ödenmemiş görünüyor. Havale ile ödüyorsanız tutar henüz bize ulaşmamış olabilir.`,
        cardSubject: "Kartınızla ilgili bir sorun olabilir, yardım edelim mi?",
        cardLead: `${name} döneminiz${periodEnd ? ` (${periodEnd})` : ""} sona erdi ve ${number} numaralı yenileme faturası${amount ? ` (${amount})` : ""} henüz ödenmemiş görünüyor. Kartınızla ilgili bir sorun olabilir (limit, kart değişimi, banka onayı); havale ile ödüyorsanız tutar henüz bize ulaşmamış olabilir.`,
      },
      deadlineInitial: due ? `Sipariş ${due} tarihine kadar açık kalır.` : "",
      deadlineRenewal: due ? `Ödeme ${due} tarihine kadar alınmazsa hizmetiniz askıya alınır ve uygulamalarınız durdurulur. Ödeme yapıldığında hizmet otomatik olarak yeniden açılır.` : "",
      card: "Aşağıdaki bağlantıdan kartla ödeyebilirsiniz.",
      priceFact: (v) => `Fatura tutarı: ${v} (KDV dahil)`,
      appsFact: (n) => `${n} uygulama`,
      cta: cardEnabled ? "Faturayı öde" : "Faturayı görüntüle",
      sign: "Alex, DeployVera",
    },
    en: {
      greeting: hi("Hi"),
      RECOVERY_INITIAL_1: {
        subject: "Your payment didn't go through. Can we help?",
        lead: `Invoice ${number}${amount ? ` (${amount})` : ""} for your ${name} order still looks unpaid. If something got stuck or you saw an error while paying, just reply to this email and we will look at it together.`,
      },
      RECOVERY_INITIAL_2: {
        subject: `Your ${name} order is ready and waiting for payment`,
        lead: "Your order includes:",
        extra: "If you like, we can do the first setup together after payment: connecting the repository, environment variables, the domain. Just reply to this email.",
      },
      RECOVERY_INITIAL_3: {
        subject: due ? `Your order will be cancelled on ${due}` : "Your order will be cancelled soon",
        lead: `If invoice ${number} is not paid, your order is cancelled automatically and you would need to place a new one to try again. If you changed your mind, there is nothing to do. If you still want it, paying the invoice is enough.`,
        extra: "If something is holding you back (price, payment method, setup), reply to this email. I read the replies myself.",
      },
      RENEWAL_HELPER: {
        subject: "Your renewal invoice is still unpaid",
        lead: `Your ${name} period${periodEnd ? ` (${periodEnd})` : ""} has ended and renewal invoice ${number}${amount ? ` (${amount})` : ""} still looks unpaid. If you pay by bank transfer, it may not have reached us yet.`,
        cardSubject: "Your renewal payment didn't go through. Is something wrong?",
        cardLead: `Your ${name} period${periodEnd ? ` (${periodEnd})` : ""} has ended and renewal invoice ${number}${amount ? ` (${amount})` : ""} still looks unpaid. There may be a problem with your card (limit, card replaced, bank approval), or a bank transfer may not have reached us yet.`,
      },
      deadlineInitial: due ? `The order stays open until ${due}.` : "",
      deadlineRenewal: due ? `If payment is not received by ${due}, your service is suspended and your apps are stopped. The service reopens automatically once the payment goes through.` : "",
      card: "You can pay by card from the link below.",
      priceFact: (v) => `Invoice total: ${v} (VAT included)`,
      appsFact: (n) => `${n} app${n === 1 ? "" : "s"}`,
      cta: cardEnabled ? "Pay the invoice" : "View the invoice",
      sign: "Alex, DeployVera",
    },
    de: {
      greeting: hi("Hallo"),
      RECOVERY_INITIAL_1: {
        subject: "Ihre Zahlung ist nicht durchgegangen. Können wir helfen?",
        lead: `Die Rechnung ${number}${amount ? ` (${amount})` : ""} für Ihre ${name}-Bestellung scheint noch unbezahlt zu sein. Wenn beim Bezahlen etwas hakte oder ein Fehler erschien, antworten Sie einfach auf diese E-Mail; wir schauen gemeinsam nach.`,
      },
      RECOVERY_INITIAL_2: {
        subject: `Ihre ${name}-Bestellung wartet nur noch auf die Zahlung`,
        lead: "Ihre Bestellung enthält:",
        extra: "Wenn Sie möchten, richten wir nach der Zahlung das erste Projekt gemeinsam ein: Repository verbinden, Umgebungsvariablen, Domain. Antworten Sie einfach auf diese E-Mail.",
      },
      RECOVERY_INITIAL_3: {
        subject: due ? `Ihre Bestellung wird am ${due} storniert` : "Ihre Bestellung wird bald storniert",
        lead: `Wird die Rechnung ${number} nicht bezahlt, wird Ihre Bestellung automatisch storniert; für einen neuen Versuch müssten Sie neu bestellen. Falls Sie sich anders entschieden haben, müssen Sie nichts tun. Wenn Sie sie weiterhin möchten, müssen Sie nur die Rechnung bezahlen.`,
        extra: "Wenn Ihnen etwas im Weg steht (Preis, Zahlungsart, Einrichtung), antworten Sie auf diese E-Mail. Ich lese die Antworten selbst.",
      },
      RENEWAL_HELPER: {
        subject: "Ihre Verlängerungsrechnung ist noch offen",
        lead: `Ihr ${name}-Zeitraum${periodEnd ? ` (${periodEnd})` : ""} ist abgelaufen und die Verlängerungsrechnung ${number}${amount ? ` (${amount})` : ""} scheint noch unbezahlt zu sein. Falls Sie per Überweisung zahlen, ist sie möglicherweise noch nicht bei uns angekommen.`,
        cardSubject: "Ihre Verlängerungszahlung ist nicht eingegangen. Gibt es ein Problem?",
        cardLead: `Ihr ${name}-Zeitraum${periodEnd ? ` (${periodEnd})` : ""} ist abgelaufen und die Verlängerungsrechnung ${number}${amount ? ` (${amount})` : ""} scheint noch unbezahlt zu sein. Möglicherweise gibt es ein Problem mit Ihrer Karte (Limit, ausgetauschte Karte, Bankfreigabe) oder eine Überweisung ist noch nicht bei uns angekommen.`,
      },
      deadlineInitial: due ? `Die Bestellung bleibt bis ${due} offen.` : "",
      deadlineRenewal: due ? `Geht die Zahlung bis ${due} nicht ein, wird Ihr Dienst ausgesetzt und Ihre Apps werden gestoppt. Nach Zahlungseingang wird der Dienst automatisch wieder freigeschaltet.` : "",
      card: "Über den Link unten können Sie mit Karte bezahlen.",
      priceFact: (v) => `Rechnungsbetrag: ${v} (inkl. MwSt.)`,
      appsFact: (n) => `${n} App${n === 1 ? "" : "s"}`,
      cta: cardEnabled ? "Rechnung bezahlen" : "Rechnung ansehen",
      sign: "Alex, DeployVera",
    },
    fr: {
      greeting: hi("Bonjour"),
      RECOVERY_INITIAL_1: {
        subject: "Votre paiement n'a pas abouti. Pouvons-nous vous aider ?",
        lead: `La facture ${number}${amount ? ` (${amount})` : ""} de votre commande ${name} semble toujours impayée. Si quelque chose a bloqué ou si une erreur s'est affichée pendant le paiement, répondez simplement à cet e-mail et nous regarderons ensemble.`,
      },
      RECOVERY_INITIAL_2: {
        subject: `Votre commande ${name} n'attend plus que le paiement`,
        lead: "Votre commande comprend :",
        extra: "Si vous le souhaitez, nous pouvons faire la première mise en place ensemble après le paiement : connexion du dépôt, variables d'environnement, domaine. Répondez simplement à cet e-mail.",
      },
      RECOVERY_INITIAL_3: {
        subject: due ? `Votre commande sera annulée le ${due}` : "Votre commande sera bientôt annulée",
        lead: `Si la facture ${number} n'est pas réglée, votre commande est annulée automatiquement et il faudrait passer une nouvelle commande pour réessayer. Si vous avez changé d'avis, vous n'avez rien à faire. Si vous la souhaitez toujours, il suffit de régler la facture.`,
        extra: "Si quelque chose vous bloque (prix, moyen de paiement, installation), répondez à cet e-mail. Je lis les réponses moi-même.",
      },
      RENEWAL_HELPER: {
        subject: "Votre facture de renouvellement n'est pas encore réglée",
        lead: `Votre période ${name}${periodEnd ? ` (${periodEnd})` : ""} est terminée et la facture de renouvellement ${number}${amount ? ` (${amount})` : ""} semble toujours impayée. Si vous payez par virement, il ne nous est peut-être pas encore parvenu.`,
        cardSubject: "Votre paiement de renouvellement n'a pas abouti. Y a-t-il un souci ?",
        cardLead: `Votre période ${name}${periodEnd ? ` (${periodEnd})` : ""} est terminée et la facture de renouvellement ${number}${amount ? ` (${amount})` : ""} semble toujours impayée. Il peut y avoir un problème avec votre carte (plafond, carte remplacée, validation de la banque), ou un virement ne nous est pas encore parvenu.`,
      },
      deadlineInitial: due ? `La commande reste ouverte jusqu'au ${due}.` : "",
      deadlineRenewal: due ? `Sans paiement avant le ${due}, votre service est suspendu et vos applications sont arrêtées. Le service est rétabli automatiquement dès réception du paiement.` : "",
      card: "Vous pouvez payer par carte depuis le lien ci-dessous.",
      priceFact: (v) => `Montant de la facture : ${v} (TVA incluse)`,
      appsFact: (n) => `${n} application${n === 1 ? "" : "s"}`,
      cta: cardEnabled ? "Régler la facture" : "Voir la facture",
      sign: "Alex, DeployVera",
    },
    zh: {
      greeting: firstName ? `${firstName}，你好：` : "你好：",
      RECOVERY_INITIAL_1: {
        subject: "你的付款没有完成，需要我们帮忙吗？",
        lead: `你订购的 ${name} 好像还没付款（发票号 ${number}${amount ? `，金额 ${amount}` : ""}）。如果支付时卡住了或者报错了，直接回复这封邮件，我们一起看看。`,
      },
      RECOVERY_INITIAL_2: {
        subject: `你的 ${name} 订单已就绪，等待付款`,
        lead: "你的订单包含：",
        extra: "如果你愿意，付款后我们可以一起完成首次部署：连接代码仓库、环境变量、域名。直接回复这封邮件即可。",
      },
      RECOVERY_INITIAL_3: {
        subject: due ? `你的订单将于 ${due} 取消` : "你的订单即将取消",
        lead: `如果发票 ${number} 未支付，订单会自动取消，之后想用需要重新下单。不打算用了的话，什么都不用做；还想用，付掉发票就行。`,
        extra: "如果有任何阻碍（价格、支付方式、部署），请回复这封邮件，我会亲自看。",
      },
      RENEWAL_HELPER: {
        subject: "你的续费发票尚未支付",
        lead: `你的 ${name} 周期${periodEnd ? `（${periodEnd}）` : ""}已结束，续费发票 ${number}${amount ? `（${amount}）` : ""}似乎仍未支付。如果你使用银行转账，款项可能尚未到账。`,
        cardSubject: "续费扣款没有成功，需要帮忙看看吗？",
        cardLead: `你的 ${name} 周期${periodEnd ? `（${periodEnd}）` : ""}已结束，续费发票 ${number}${amount ? `（${amount}）` : ""}似乎仍未支付。可能是银行卡出了问题（额度、换卡、银行确认），也可能是转账尚未到账。`,
      },
      deadlineInitial: due ? `订单保留至 ${due}。` : "",
      deadlineRenewal: due ? `如果在 ${due} 前仍未收到付款，服务将被暂停，应用会停止运行。付款完成后服务会自动恢复。` : "",
      card: "点击下方链接即可刷卡支付。",
      priceFact: (v) => `发票金额：${v}（含税）`,
      appsFact: (n) => `${n} 个应用`,
      cta: cardEnabled ? "支付发票" : "查看发票",
      sign: "Alex, DeployVera",
    },
  }[L];

  const part = T[N];
  const cardProblem = Boolean(cardEnabled && paymentFailure);
  const subject = N === "RENEWAL_HELPER" && cardProblem ? part.cardSubject : part.subject;
  const lead = N === "RENEWAL_HELPER" && cardProblem ? part.cardLead : part.lead;
  const facts = [];
  const paras = [];
  if (N === "RECOVERY_INITIAL_2") {
    if (resources) facts.push(resources);
    if (Number.isFinite(appCount) && appCount > 0) facts.push(T.appsFact(appCount));
    if (amount) facts.push(T.priceFact(amount));
    if (part.extra) paras.push(part.extra);
    if (T.deadlineInitial) paras.push(T.deadlineInitial);
  } else if (N === "RECOVERY_INITIAL_3") {
    if (T.deadlineInitial) paras.push(T.deadlineInitial);
    if (part.extra) paras.push(part.extra);
  } else if (N === "RENEWAL_HELPER") {
    if (T.deadlineRenewal) paras.push(T.deadlineRenewal);
  } else if (T.deadlineInitial) {
    paras.push(T.deadlineInitial);
  }
  // Havale/EFT teklifi kaldırıldı: yeni ödemeler yalnız Paddle (kart/PayPal) üzerinden alınır.
  if (cardEnabled) paras.push(T.card);

  return { lang: L, subject, greeting: T.greeting, lead, facts, paras, cta: T.cta, sign: T.sign };
}

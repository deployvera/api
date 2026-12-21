/**
 * Kurucunun yeni hesaba yazdığı tek seferlik kişisel not (5 dil × 4 durum). Birinci tekil şahıs; markasız:
 * düz metin + düz paragraflı HTML (logo/başlık/düğme yok), her dilde aynı İngilizce imza.
 * Hizmet mesajıdır: fiyat, indirim ya da kampanya içermez (docs/ops/onboarding-nudge.md, "Hukuki not").
 *
 * Durum (`claim_onboarding_nudges`, migration 204):
 *   none   — hiç hizmeti yok            free — ücretsiz planı var, projesi yok
 *   paid   — ücretli paketi var, projesi yok   active — en az bir proje oluşturmuş
 *
 * Almanca giriş küçük harfle başlar (virgüllü hitaptan sonra kural); Fransızca büyük harfle başlar.
 * `active` metni "gördüm" demez: hesabı izliyormuş izlenimi vermesin diye teşekkür eder.
 */
import { OFFER_SIGNATURE, offerSignatureHtml, offerSignatureText } from "./upgrade-offer-copy.js";

export const NUDGE_LANGS = ["tr", "en", "de", "fr", "zh"];
export const NUDGE_STAGES = ["none", "free", "paid", "active"];

/** Kurucunun İngilizce imzası; teklif e-postasındaki iki dilli imzayla aynı biçim, yalnız unvan ve slogan İngilizce. */
export const FOUNDER_SIGNATURE_EN = Object.freeze({
  ...OFFER_SIGNATURE,
  role: "Founder, DeployVera",
  tagline: "Deploy from Git at a flat price.",
});

const COPY = {
  tr: {
    greeting: (first) => `Merhaba${first ? ` ${first}` : ""},`,
    build: "Derleme hata verirse ya da uygulamanız açılmazsa bu e-postayı yanıtlayıp hatayı gönderin; bakıp neyi değiştirmeniz gerektiğini yazarım.",
    guide: (url) => `Kendiniz denemek isterseniz rehber burada: ${url}`,
    footer: "Bu e-posta, hesabınızı yeni açtığınız için bir kez gönderildi.",
    unsubscribe: "Bu tür e-postaları almak istemiyorum",
    stages: (me) => ({
      none: {
        subject: "İlk uygulamanızı birlikte yayına alalım mı?",
        intro: `Ben ${me}, DeployVera'nın kurucusuyum. Hesabınız hazır ama henüz bir hizmet başlatmadınız.`,
        help: "Hangi paketi seçeceğinizi bilmiyorsanız yardımcı olabilirim; isterseniz hemen kalıcı ücretsiz planı (1 uygulama) deneyebilirsiniz.",
        body: "Bu e-postayı yanıtlayıp projenizi anlatmanız ya da deponuzun bağlantısını göndermeniz yeterli; Dockerfile'ınız yoksa onu da birlikte hazırlarız.",
        closing: "Nasıl bir proje yayınlamak istiyorsunuz? Tek satır yazsanız yeter.",
      },
      free: {
        subject: "Ücretsiz planınız hazır: ilk uygulamanızı yayına alalım",
        intro: `Ben ${me}, DeployVera'nın kurucusuyum. Ücretsiz planınız aktif ama üzerinde henüz yayında bir uygulama yok.`,
        body: "Deponuzun bağlantısını gönderin, kurulumu ben üstleneyim. Dockerfile'ınız yoksa ona da birlikte bakarız.",
        closing: "Ne yayınlamak istiyorsunuz? Tek satır yazsanız yeter, oradan devam ederiz.",
      },
      paid: {
        subject: "Paketiniz aktif: ilk uygulamanızı birlikte yayına alalım",
        intro: `Ben ${me}, DeployVera'nın kurucusuyum. Paketiniz hazır ama üzerinde henüz yayında bir uygulama görünmüyor.`,
        help: "Depo bağlama, ortam değişkenleri veya kurulum adımlarında yardıma ihtiyacınız olursa bu e-postayı yanıtlamanız yeterli.",
        body: "İsterseniz deponuzun bağlantısını gönderin, kurulumu ve ilk yayını sizin için ben hazırlayayım.",
        closing: "İlk olarak hangi projenizi yayına almayı planlıyorsunuz?",
      },
      active: {
        subject: "İlk projeniz nasıl gidiyor?",
        intro: `Ben ${me}, DeployVera'nın kurucusuyum. İlk projenizi oluşturduğunuz için teşekkürler, hoş geldiniz.`,
        help: "Alan adı bağlama, ortam değişkenleri ya da veritabanı gibi konularda takıldığınız bir yer olursa bu e-postayı yanıtlamanız yeterli.",
        closing: "Şu ana kadar her şey yolunda gitti mi? Tek satır yazsanız yeter.",
      },
    }),
  },
  en: {
    greeting: (first) => `Hi${first ? ` ${first}` : ""},`,
    build: "If a build fails or your app won't start, reply with the error and I'll look at it and tell you what to change.",
    guide: (url) => `If you'd rather try it yourself, the quickstart is here: ${url}`,
    footer: "You just created your account, so this email is sent once.",
    unsubscribe: "Unsubscribe from these e-mails",
    stages: (me) => ({
      none: {
        subject: "Shall we get your first app live?",
        intro: `I'm ${me}, founder of DeployVera. Your account is ready, but you haven't started a service yet.`,
        help: "Not sure which plan fits? I can help you choose, or you can start right away on the permanent free plan (1 app included).",
        body: "Reply with what you're building or your repository link and I'll help set it up. No Dockerfile yet? We'll sort it out together.",
        closing: "What are you trying to ship? One line is enough and we'll go from there.",
      },
      free: {
        subject: "Your free plan is ready: let's deploy your first app",
        intro: `I'm ${me}, founder of DeployVera. Your free plan is active, and nothing is running on it yet.`,
        body: "Reply with your repository link and I'll handle the setup. No Dockerfile yet? We'll figure it out together.",
        closing: "What are you trying to ship? One line is enough.",
      },
      paid: {
        subject: "Your plan is active: let's get your first app live",
        intro: `I'm ${me}, founder of DeployVera. Your paid plan is active, and there's no app deployed on it yet.`,
        help: "If you need help connecting a repository, setting environment variables, or configuring builds, reply to this email.",
        body: "Share your repository link anytime and I'll help prepare your first deployment.",
        closing: "Which project are you planning to deploy first?",
      },
      active: {
        subject: "How is your first project going?",
        intro: `I'm ${me}, founder of DeployVera. Thanks for creating your first project. Welcome.`,
        help: "If you get stuck on a custom domain, environment variables or a database, just reply to this email.",
        closing: "Has everything gone smoothly so far? One line is enough.",
      },
    }),
  },
  de: {
    greeting: (first) => `Hallo${first ? ` ${first}` : ""},`,
    build: "Wenn ein Build fehlschlägt oder Ihre App nicht startet, schicken Sie mir einfach die Fehlermeldung als Antwort. Ich sehe sie mir an und schreibe Ihnen, was Sie ändern müssen.",
    guide: (url) => `Falls Sie es selbst probieren möchten, finden Sie hier den Einstieg: ${url}`,
    footer: "Diese E-Mail erhalten Sie einmalig, weil Sie gerade Ihr Konto erstellt haben.",
    unsubscribe: "Diese E-Mails abbestellen",
    stages: (me) => ({
      none: {
        subject: "Bringen wir Ihre erste App gemeinsam online?",
        intro: `ich bin ${me}, Gründer von DeployVera. Ihr Konto ist bereit, aber Sie haben noch keinen Tarif ausgewählt.`,
        help: "Wenn Sie unsicher sind, welcher Tarif passt, helfe ich Ihnen gern bei der Auswahl. Sie können auch sofort den dauerhaft kostenlosen Tarif (1 App) testen.",
        body: "Schicken Sie mir gern den Link zu Ihrem Repository oder beschreiben Sie kurz Ihr Projekt, und ich helfe Ihnen bei der Einrichtung. Noch kein Dockerfile? Das richten wir zusammen ein.",
        closing: "Was möchten Sie veröffentlichen? Eine kurze Zeile genügt.",
      },
      free: {
        subject: "Ihr Gratis-Tarif wartet auf die erste App",
        intro: `ich bin ${me}, Gründer von DeployVera. Ihr kostenloser Tarif ist aktiv, aber es läuft noch keine App.`,
        body: "Schicken Sie mir den Link zu Ihrem Repository, dann übernehme ich die Einrichtung. Noch kein Dockerfile? Das klären wir zusammen.",
        closing: "Was möchten Sie starten? Eine kurze Zeile genügt.",
      },
      paid: {
        subject: "Ihr Tarif ist aktiv, jetzt fehlt nur die App",
        intro: `ich bin ${me}, Gründer von DeployVera. Ihr Tarif ist aktiv, aber es ist noch keine App online.`,
        help: "Falls Sie beim Verbinden des Repositories, bei Umgebungsvariablen oder beim Build Hilfe brauchen, antworten Sie einfach auf diese E-Mail.",
        body: "Schicken Sie mir gern den Link zu Ihrem Repository, dann helfe ich Ihnen beim ersten Deployment.",
        closing: "Welches Projekt soll zuerst online gehen?",
      },
      active: {
        subject: "Wie läuft Ihr erstes Projekt?",
        intro: `ich bin ${me}, Gründer von DeployVera. Schön, dass Sie Ihr erstes Projekt angelegt haben. Willkommen.`,
        help: "Falls Sie bei eigener Domain, Umgebungsvariablen oder einer Datenbank nicht weiterkommen, antworten Sie direkt auf diese E-Mail.",
        closing: "Hat bisher alles geklappt? Eine kurze Zeile genügt.",
      },
    }),
  },
  fr: {
    greeting: (first) => `Bonjour${first ? ` ${first}` : ""},`,
    build: "Si un build échoue ou si votre application ne démarre pas, envoyez-moi le message d'erreur en réponse : je regarderai et je vous dirai quoi changer.",
    guide: (url) => `Si vous préférez essayer par vous-même, le guide est ici : ${url}`,
    footer: "Vous recevez cet e-mail une seule fois, parce que vous venez de créer votre compte.",
    unsubscribe: "Se désabonner de ces e-mails",
    stages: (me) => ({
      none: {
        subject: "Et si on mettait votre première app en ligne ensemble ?",
        intro: `Je suis ${me}, fondateur de DeployVera. Votre compte est prêt, mais vous n'avez pas encore choisi de service.`,
        help: "Vous hésitez sur le forfait ? Je peux vous aider à choisir, ou vous pouvez commencer tout de suite avec le forfait gratuit permanent (1 app).",
        body: "Répondez avec le lien de votre dépôt ou quelques mots sur votre projet, et je vous aiderai pour la mise en ligne. Pas encore de Dockerfile ? Nous le préparerons ensemble.",
        closing: "Que souhaitez-vous déployer ? Une simple ligne suffit.",
      },
      free: {
        subject: "Votre forfait gratuit n'attend que votre app",
        intro: `Je suis ${me}, fondateur de DeployVera. Votre forfait gratuit est actif, mais aucune application n'est encore en ligne.`,
        body: "Répondez avec le lien de votre dépôt et je m'occupe de la configuration. Pas encore de Dockerfile ? Nous verrons cela ensemble.",
        closing: "Quel projet préparez-vous ? Une simple ligne suffit.",
      },
      paid: {
        subject: "Votre service est actif, il ne manque que l'app",
        intro: `Je suis ${me}, fondateur de DeployVera. Votre service est actif, mais aucun déploiement n'a encore été lancé.`,
        help: "Si vous avez besoin d'aide pour connecter votre dépôt, définir des variables d'environnement ou configurer le build, répondez à cet e-mail.",
        body: "Envoyez-moi le lien de votre dépôt et je vous aiderai à préparer votre première mise en production.",
        closing: "Quel projet souhaitez-vous lancer en premier ?",
      },
      active: {
        subject: "Comment se passe votre premier projet ?",
        intro: `Je suis ${me}, fondateur de DeployVera. Merci d'avoir créé votre premier projet. Bienvenue.`,
        help: "Si vous êtes bloqué sur un domaine personnalisé, des variables d'environnement ou une base de données, répondez simplement à cet e-mail.",
        closing: "Tout s'est bien passé jusqu'ici ? Une simple ligne suffit.",
      },
    }),
  },
  zh: {
    greeting: (first) => `你好${first ? `，${first}` : ""}：`,
    build: "如果构建失败或应用无法启动，请把报错信息回复给我，我会查看并告诉你需要修改什么。",
    guide: (url) => `如果你想先自己尝试，快速入门指南在这里：${url}`,
    footer: "你刚注册了账户，所以收到这封邮件，仅此一次。",
    unsubscribe: "取消订阅这些邮件",
    stages: (me) => ({
      none: {
        subject: "一起把你的第一个应用上线吧？",
        intro: `我是 DeployVera 的创始人 ${me}。你的账户已经就绪，但目前还没有开通任何服务。`,
        help: "拿不准选哪个套餐的话，我可以帮你挑；你也可以立即试用永久免费套餐（包含 1 个应用）。",
        body: "回信发来代码仓库链接，或者简单说说你的项目，我来帮你部署上线。没有 Dockerfile 也没关系，我们一起写。",
        closing: "你打算部署什么项目？回一句话就行。",
      },
      free: {
        subject: "免费套餐开好了，部署第一个应用吧",
        intro: `我是 DeployVera 的创始人 ${me}。你的免费套餐已激活，但还没有正在运行的应用。`,
        body: "回复你的代码仓库链接即可，设置由我来处理。即使没有 Dockerfile，我们也可以一起配好。",
        closing: "你准备部署什么项目？回复一句话即可。",
      },
      paid: {
        subject: "套餐已生效，就差第一次部署了",
        intro: `我是 DeployVera 的创始人 ${me}。你的付费套餐已激活，但还没有部署任何应用。`,
        help: "如果在绑定代码仓库、配置环境变量或构建设置时遇到困难，请直接回复这封邮件。",
        body: "把你的仓库链接发给我，我可以协助你完成第一次上线。",
        closing: "你计划先上线哪个项目？",
      },
      active: {
        subject: "第一个项目进展如何？",
        intro: `我是 DeployVera 的创始人 ${me}。感谢你创建了第一个项目，欢迎加入。`,
        help: "如果在绑定自定义域名、配置环境变量或数据库时遇到困难，请随时直接回复这封邮件问我。",
        closing: "到目前为止一切顺利吗？回复一句话即可。",
      },
    }),
  },
};

const pick = (value, allowed, fallback) => {
  const normalized = String(value || "").trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
};

/** Yalnız ilk ad, yalnız harfler: ad alanına yazılmış satır sonu ya da HTML gövdeye taşınmaz. */
const firstNameOf = (name) => String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);

/**
 * @param {{ name?: string, lang?: string, senderName: string, stage?: string, panel: string, escapeHtml: (value: unknown) => string, unsubscribeUrl?: string|null }} input
 *   `unsubscribeUrl`: verilirse altbilgiye abonelikten çıkma bağlantısı eklenir (mailer aynı adresi List-Unsubscribe başlığına yazar).
 * @returns {{ subject: string, text: string, html: string }}
 */
export function onboardingNudgeMail({ name, lang = "en", senderName, stage = "none", panel, escapeHtml, unsubscribeUrl = null }) {
  const normalizedLang = pick(lang, NUDGE_LANGS, "en");
  const normalizedStage = pick(stage, NUDGE_STAGES, "none");
  const pack = COPY[normalizedLang];
  const copy = pack.stages(String(senderName || "").trim().split(/\s+/)[0])[normalizedStage];
  // Proje oluşturmuş hesaba başlangıç rehberi önerilmez.
  const guideUrl = normalizedStage === "active" ? null : `${panel}/docs/${normalizedLang}/quickstart`;
  const signature = { ...FOUNDER_SIGNATURE_EN, name: senderName };

  const blocks = [
    pack.greeting(firstNameOf(name)),
    copy.intro,
    copy.help,
    copy.body,
    pack.build,
    guideUrl ? pack.guide(guideUrl) : null,
    copy.closing,
  ].filter(Boolean);

  const unsubscribeText = unsubscribeUrl ? `${pack.unsubscribe}: ${unsubscribeUrl}\n` : "";
  const text = `${blocks.join("\n\n")}\n\n${offerSignatureText(signature)}\n\n${pack.footer}\n${unsubscribeText}`;

  const paragraph = (block) => {
    const escaped = escapeHtml(block);
    const linked = guideUrl
      ? escaped.split(escapeHtml(guideUrl)).join(`<a href="${escapeHtml(guideUrl)}">${escapeHtml(guideUrl)}</a>`)
      : escaped;
    return `<p style="margin:0 0 14px;">${linked}</p>`;
  };
  const unsubscribeHtml = unsubscribeUrl
    ? `<br><a href="${escapeHtml(unsubscribeUrl)}" style="color:#888888;">${escapeHtml(pack.unsubscribe)}</a>`
    : "";
  const html = `<!DOCTYPE html>
<html lang="${normalizedLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(copy.subject)}</title></head>
<body style="margin:0;padding:16px;background:#ffffff;color:#222222;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;">
<div style="max-width:560px;">
${blocks.map(paragraph).join("\n")}
${offerSignatureHtml(escapeHtml, signature)}
<p style="margin:24px 0 0;font-size:12px;color:#888888;">${escapeHtml(pack.footer)}${unsubscribeHtml}</p>
</div>
</body></html>`;

  return { subject: copy.subject, text, html };
}

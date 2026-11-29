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
    unsubscribe: "Bu tür e-postaları almak istemiyorum",
    stages: (me) => ({
      none: {
      },
      free: {
      },
      paid: {
      },
      active: {
      },
    }),
  },
  en: {
    greeting: (first) => `Hi${first ? ` ${first}` : ""},`,
    build: "If a build fails or your app won't start, reply with the error and I'll look at it and tell you what to change.",
    guide: (url) => `If you'd rather try it yourself, the quickstart is here: ${url}`,
    unsubscribe: "Unsubscribe from these e-mails",
    stages: (me) => ({
      none: {
        body: "Reply with what you're building or your repository link and I'll help set it up. No Dockerfile yet? We'll sort it out together.",
        closing: "What are you trying to ship? One line is enough and we'll go from there.",
      },
      free: {
        intro: `I'm ${me}, founder of DeployVera. Your free plan is active, and nothing is running on it yet.`,
        body: "Reply with your repository link and I'll handle the setup. No Dockerfile yet? We'll figure it out together.",
        closing: "What are you trying to ship? One line is enough.",
      },
      paid: {
        intro: `I'm ${me}, founder of DeployVera. Your paid plan is active, and there's no app deployed on it yet.`,
        body: "Share your repository link anytime and I'll help prepare your first deployment.",
        closing: "Which project are you planning to deploy first?",
      },
      active: {
        intro: `I'm ${me}, founder of DeployVera. Thanks for creating your first project. Welcome.`,
        closing: "Has everything gone smoothly so far? One line is enough.",
      },
    }),
  },
  de: {
    greeting: (first) => `Hallo${first ? ` ${first}` : ""},`,
    unsubscribe: "Diese E-Mails abbestellen",
    stages: (me) => ({
      none: {
      },
      free: {
      },
      paid: {
        closing: "Welches Projekt soll zuerst online gehen?",
      },
      active: {
        closing: "Hat bisher alles geklappt? Eine kurze Zeile genügt.",
      },
    }),
  },
  fr: {
    greeting: (first) => `Bonjour${first ? ` ${first}` : ""},`,
    guide: (url) => `Si vous préférez essayer par vous-même, le guide est ici : ${url}`,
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
        intro: `Je suis ${me}, fondateur de DeployVera. Votre forfait gratuit est actif, mais aucune application n'est encore en ligne.`,
        body: "Répondez avec le lien de votre dépôt et je m'occupe de la configuration. Pas encore de Dockerfile ? Nous verrons cela ensemble.",
        closing: "Quel projet préparez-vous ? Une simple ligne suffit.",
      },
      paid: {
        intro: `Je suis ${me}, fondateur de DeployVera. Votre service est actif, mais aucun déploiement n'a encore été lancé.`,
        body: "Envoyez-moi le lien de votre dépôt et je vous aiderai à préparer votre première mise en production.",
        closing: "Quel projet souhaitez-vous lancer en premier ?",
      },
      active: {
        intro: `Je suis ${me}, fondateur de DeployVera. Merci d'avoir créé votre premier projet. Bienvenue.`,
        closing: "Tout s'est bien passé jusqu'ici ? Une simple ligne suffit.",
      },
    }),
  },
  zh: {
    greeting: (first) => `你好${first ? `，${first}` : ""}：`,
    build: "如果构建失败或应用无法启动，请把报错信息回复给我，我会查看并告诉你需要修改什么。",
    guide: (url) => `如果你想先自己尝试，快速入门指南在这里：${url}`,
    unsubscribe: "取消订阅这些邮件",
    stages: (me) => ({
      none: {
        intro: `我是 DeployVera 的创始人 ${me}。你的账户已经就绪，但目前还没有开通任何服务。`,
      },
      free: {
        intro: `我是 DeployVera 的创始人 ${me}。你的免费套餐已激活，但还没有正在运行的应用。`,
        body: "回复你的代码仓库链接即可，设置由我来处理。即使没有 Dockerfile，我们也可以一起配好。",
        closing: "你准备部署什么项目？回复一句话即可。",
      },
      paid: {
        body: "把你的仓库链接发给我，我可以协助你完成第一次上线。",
        closing: "你计划先上线哪个项目？",
      },
      active: {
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

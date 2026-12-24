// 100. aktif kullanıcı kutlama e-postası (5 dil). Hediye: ömür boyu %50 indirim, tüm paketler (db/190).
export const MILESTONE_LANGS = ["tr", "en", "de", "fr", "zh"];

export function milestoneCopy({ lang, firstName = "", milestone = 100 }) {
  const L = MILESTONE_LANGS.includes(lang) ? lang : "en";
  const n = Number(milestone) || 100;
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const T = {
    tr: {
      subject: `DeployVera'nın ${n}. kullanıcısı sizsiniz`,
      greeting: hi("Merhaba", ","),
      lead: `Az önce hesabınızı doğruladınız ve DeployVera'nın ${n}. aktif kullanıcısı oldunuz. Size bir teşekkür hediyemiz var.`,
      gift: "Hesabınıza ömür boyu %50 indirim tanımladık. Hangi paketi seçerseniz seçin (Eko, Standart veya Pro) her yenilemede yarı fiyata ödersiniz. Bir kod girmenize gerek yok; indirim sipariş sırasında otomatik uygulanır.",
      help: "Kurulumda yardım isterseniz bu e-postaya yanıt verin, ilk dağıtımınızı birlikte yapalım.",
      cta: "Paketleri gör",
      sign: "Alex, DeployVera kurucusu",
    },
    en: {
      subject: `You are DeployVera's user #${n}`,
      greeting: hi("Hi", ","),
      lead: `You just verified your account and became DeployVera's ${n}th active user. We have a thank-you gift for you.`,
      gift: "Your account now has a lifetime 50% discount. Whichever plan you choose (Studio, Standard or Pro), you pay half on every renewal. No code needed; the discount is applied automatically when you order.",
      help: "If you want a hand with the setup, just reply to this email and we will do your first deployment together.",
      cta: "See the plans",
      sign: "Alex, founder of DeployVera",
    },
    de: {
      subject: `Sie sind Nutzer Nr. ${n} bei DeployVera`,
      greeting: hi("Hallo", ","),
      lead: `Sie haben gerade Ihr Konto bestätigt und sind der ${n}. aktive Nutzer von DeployVera. Wir haben ein Dankeschön für Sie.`,
      gift: "Ihr Konto erhält dauerhaft 50 % Rabatt. Egal welchen Tarif Sie wählen (Einstieg, Standard oder Pro), Sie zahlen bei jeder Verlängerung nur die Hälfte. Kein Code nötig; der Rabatt wird bei der Bestellung automatisch angewendet.",
      help: "Wenn Sie Hilfe bei der Einrichtung möchten, antworten Sie einfach auf diese E-Mail, wir machen Ihr erstes Deployment gemeinsam.",
      cta: "Tarife ansehen",
      sign: "Alex, Gründer von DeployVera",
    },
    fr: {
      subject: `Vous êtes le ${n}e utilisateur de DeployVera`,
      greeting: hi("Bonjour", ","),
      lead: `Vous venez de valider votre compte et vous êtes le ${n}e utilisateur actif de DeployVera. Nous avons un cadeau pour vous remercier.`,
      gift: "Votre compte bénéficie désormais de 50 % de réduction à vie. Quelle que soit l'offre choisie (Essentiel, Standard ou Pro), vous payez moitié prix à chaque renouvellement. Aucun code nécessaire : la réduction est appliquée automatiquement à la commande.",
      help: "Si vous voulez de l'aide pour l'installation, répondez simplement à cet e-mail et nous ferons votre premier déploiement ensemble.",
      cta: "Voir les offres",
      sign: "Alex, fondateur de DeployVera",
    },
    zh: {
      subject: `你是 DeployVera 的第 ${n} 位用户`,
      greeting: hi("你好", "，"),
      lead: `你刚刚完成了账户验证，成为 DeployVera 的第 ${n} 位活跃用户。我们为你准备了一份感谢礼物。`,
      gift: "你的账户已获得终身 5 折优惠。无论选择哪个套餐（入门版、标准版或专业版），每次续费都只需支付一半。无需输入优惠码，下单时自动生效。",
      help: "如需安装帮助，直接回复此邮件，我们一起完成你的第一次部署。",
      cta: "查看套餐",
      sign: "Alex，DeployVera 创始人",
    },
  }[L];
  return { lang: L, ...T };
}

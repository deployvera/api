// 100. aktif kullanıcı kutlama e-postası (5 dil). Hediye: ömür boyu %50 indirim, tüm paketler (db/190).
export const MILESTONE_LANGS = ["tr", "en", "de", "fr", "zh"];

export function milestoneCopy({ lang, firstName = "", milestone = 100 }) {
  const L = MILESTONE_LANGS.includes(lang) ? lang : "en";
  const n = Number(milestone) || 100;
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const T = {
    tr: {
      greeting: hi("Merhaba", ","),
      gift: "Hesabınıza ömür boyu %50 indirim tanımladık. Hangi paketi seçerseniz seçin (Eko, Standart veya Pro) her yenilemede yarı fiyata ödersiniz. Bir kod girmenize gerek yok; indirim sipariş sırasında otomatik uygulanır.",
      help: "Kurulumda yardım isterseniz bu e-postaya yanıt verin, ilk dağıtımınızı birlikte yapalım.",
      cta: "Paketleri gör",
      sign: "Alex, DeployVera kurucusu",
    },
    en: {
      greeting: hi("Hi", ","),
      help: "If you want a hand with the setup, just reply to this email and we will do your first deployment together.",
      cta: "See the plans",
      sign: "Alex, founder of DeployVera",
    },
    de: {
      greeting: hi("Hallo", ","),
      gift: "Ihr Konto erhält dauerhaft 50 % Rabatt. Egal welchen Tarif Sie wählen (Einstieg, Standard oder Pro), Sie zahlen bei jeder Verlängerung nur die Hälfte. Kein Code nötig; der Rabatt wird bei der Bestellung automatisch angewendet.",
      help: "Wenn Sie Hilfe bei der Einrichtung möchten, antworten Sie einfach auf diese E-Mail, wir machen Ihr erstes Deployment gemeinsam.",
      cta: "Tarife ansehen",
      sign: "Alex, Gründer von DeployVera",
    },
    fr: {
      greeting: hi("Bonjour", ","),
      gift: "Votre compte bénéficie désormais de 50 % de réduction à vie. Quelle que soit l'offre choisie (Essentiel, Standard ou Pro), vous payez moitié prix à chaque renouvellement. Aucun code nécessaire : la réduction est appliquée automatiquement à la commande.",
      help: "Si vous voulez de l'aide pour l'installation, répondez simplement à cet e-mail et nous ferons votre premier déploiement ensemble.",
      cta: "Voir les offres",
      sign: "Alex, fondateur de DeployVera",
    },
    zh: {
      cta: "查看套餐",
      sign: "Alex，DeployVera 创始人",
    },
  }[L];
  return { lang: L, ...T };
}

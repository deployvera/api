export const FIRST_LIVE_LANGS = ["tr", "en", "de", "fr", "zh"];

const clean = (t) => String(t || "").replace(/[\r\n<>]/g, " ").trim().slice(0, 80);

export function firstLiveCopy({ lang, firstName = "", project = "", hasUrl = true }) {
  const L = FIRST_LIVE_LANGS.includes(lang) ? lang : "en";
  const p = clean(project);
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const T = {
    tr: {
      greeting: hi("Merhaba", ","),
      sign: "Alex, DeployVera",
    },
    en: {
      greeting: hi("Hi", ","),
      where: hasUrl ? "Your project is live at:" : "Your project runs on a private network; you can follow it from the panel.",
      cta: hasUrl ? "Open your project" : "Go to the panel",
      sign: "Alex, DeployVera",
    },
    de: {
      greeting: hi("Hallo", ","),
      where: hasUrl ? "Ihr Projekt ist erreichbar unter:" : "Ihr Projekt läuft in einem privaten Netz; Sie können es im Panel verfolgen.",
      cta: hasUrl ? "Projekt öffnen" : "Zum Panel",
      sign: "Alex, DeployVera",
    },
    fr: {
      greeting: hi("Bonjour", ","),
      where: hasUrl ? "Votre projet est accessible à l'adresse :" : "Votre projet tourne sur un réseau privé ; vous pouvez le suivre depuis le panneau.",
      cta: hasUrl ? "Ouvrir le projet" : "Aller au panneau",
      sign: "Alex, DeployVera",
    },
    zh: {
      cta: hasUrl ? "打开项目" : "前往面板",
      sign: "Alex，DeployVera",
    },
  }[L];
  return { lang: L, ...T };
}

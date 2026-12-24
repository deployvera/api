// "İlk projen yayında" kullanıcı e-postası (5 dil). Yalnız kullanıcının ilk canlı projesinde (db/153 FIRST_LIVE).
export const FIRST_LIVE_LANGS = ["tr", "en", "de", "fr", "zh"];

const clean = (t) => String(t || "").replace(/[\r\n<>]/g, " ").trim().slice(0, 80);

export function firstLiveCopy({ lang, firstName = "", project = "", hasUrl = true }) {
  const L = FIRST_LIVE_LANGS.includes(lang) ? lang : "en";
  const p = clean(project);
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const T = {
    tr: {
      subject: `Tebrikler, ilk projeniz yayında`,
      greeting: hi("Merhaba", ","),
      lead: `${p ? `${p} ` : "İlk projeniz "}DeployVera'da yayına çıktı. İlk dağıtımı tamamladınız.`,
      where: hasUrl ? "Projeniz şu adreste canlı:" : "Projeniz özel ağda çalışıyor; durumunu panelden izleyebilirsiniz.",
      next: "Ortam değişkenlerini panelden düzenleyebilirsiniz. Ücretli planlarda kendi alan adınızı bağlayabilir ve her push'ta otomatik dağıtımı açabilirsiniz. Takıldığınız bir şey olursa bu e-postaya yanıt vermeniz yeterli.",
      cta: hasUrl ? "Projenizi açın" : "Panele gidin",
      sign: "Alex, DeployVera",
    },
    en: {
      subject: "Congrats, your first project is live",
      greeting: hi("Hi", ","),
      lead: `${p || "Your first project"} is now live on DeployVera. You just finished your first deployment.`,
      where: hasUrl ? "Your project is live at:" : "Your project runs on a private network; you can follow it from the panel.",
      next: "You can edit environment variables in the panel. On paid plans you can also connect your own domain and turn on automatic deploys on every push. If you get stuck, just reply to this email.",
      cta: hasUrl ? "Open your project" : "Go to the panel",
      sign: "Alex, DeployVera",
    },
    de: {
      subject: "Glückwunsch, Ihr erstes Projekt ist live",
      greeting: hi("Hallo", ","),
      lead: `${p || "Ihr erstes Projekt"} ist jetzt live auf DeployVera. Ihr erstes Deployment hat geklappt.`,
      where: hasUrl ? "Ihr Projekt ist erreichbar unter:" : "Ihr Projekt läuft in einem privaten Netz; Sie können es im Panel verfolgen.",
      next: "Umgebungsvariablen bearbeiten Sie im Panel. In bezahlten Tarifen können Sie außerdem Ihre eigene Domain verbinden und automatische Deployments bei jedem Push aktivieren. Wenn Sie nicht weiterkommen, antworten Sie einfach auf diese E-Mail.",
      cta: hasUrl ? "Projekt öffnen" : "Zum Panel",
      sign: "Alex, DeployVera",
    },
    fr: {
      subject: "Bravo, votre premier projet est en ligne",
      greeting: hi("Bonjour", ","),
      lead: `${p || "Votre premier projet"} est maintenant en ligne sur DeployVera. Votre premier déploiement est réussi.`,
      where: hasUrl ? "Votre projet est accessible à l'adresse :" : "Votre projet tourne sur un réseau privé ; vous pouvez le suivre depuis le panneau.",
      next: "Vous pouvez modifier les variables d'environnement depuis le panneau. Avec les offres payantes, vous pouvez aussi connecter votre propre domaine et activer le déploiement automatique à chaque push. En cas de blocage, répondez simplement à cet e-mail.",
      cta: hasUrl ? "Ouvrir le projet" : "Aller au panneau",
      sign: "Alex, DeployVera",
    },
    zh: {
      subject: "恭喜，你的第一个项目上线了",
      greeting: hi("你好", "，"),
      lead: `${p || "你的第一个项目"}已在 DeployVera 上线。第一次部署成功了。`,
      where: hasUrl ? "项目访问地址：" : "你的项目运行在私有网络中，可在面板中查看状态。",
      next: "你可以在面板中编辑环境变量。付费套餐还可以绑定自己的域名，并开启每次推送自动部署。遇到问题，直接回复此邮件即可。",
      cta: hasUrl ? "打开项目" : "前往面板",
      sign: "Alex，DeployVera",
    },
  }[L];
  return { lang: L, ...T };
}

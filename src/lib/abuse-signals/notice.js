/**
 * "Ele geçirilme şüphesi" sahibi bildirimi (e-posta + panel). Nötr, yardımcı dil; suçlama yok.
 * Kanıt ayrıntısı, başka kullanıcı verisi ve sır içermez.
 */
export const NOTICE_LANGS = ["tr", "en", "de", "fr", "zh"];

const COPY = {
  tr: {
    subject: (p) => `"${p}" projenizde olağandışı etkinlik tespit edildi`,
    greet: (n) => (n ? `Merhaba ${n},` : "Merhaba,"),
    stepsTitle: "Yapmanız önerilenler",
    steps: ["Bağımlılıklarınızı güncelleyin ve bilinen açıklar için denetleyin.", "Ortam değişkenlerindeki tüm gizli anahtarları ve parolaları değiştirin.", "Kodunuzu ve Dockerfile dosyanızı gözden geçirin.", "Düzeltmeleri yaptıktan sonra projeyi yeniden yayınlayın."],
  },
  en: {
    subject: (p) => `Unusual activity detected in your project "${p}"`,
    greet: (n) => (n ? `Hello ${n},` : "Hello,"),
    why: "This usually happens when someone gains outside access through an outdated dependency or a leaked secret key.",
    stepsTitle: "Recommended next steps",
    steps: ["Update your dependencies and check them for known vulnerabilities.", "Rotate every secret and password stored in your environment variables.", "Review your code and Dockerfile.", "Redeploy the project once the fixes are in place."],
    appeal: (c) => `To have the project re-enabled, open a support ticket from the panel or write to ${c}. Your request will be reviewed and you may appeal this decision.`,
    button: "Open Dashboard",
  },
  de: {
    subject: (p) => `Ungewöhnliche Aktivität in Ihrem Projekt "${p}" erkannt`,
    greet: (n) => (n ? `Hallo ${n},` : "Hallo,"),
    why: "Das passiert meist, wenn jemand über eine veraltete Abhängigkeit oder einen durchgesickerten geheimen Schlüssel von außen Zugriff erhält.",
    stepsTitle: "Empfohlene nächste Schritte",
    steps: ["Aktualisieren Sie Ihre Abhängigkeiten und prüfen Sie sie auf bekannte Schwachstellen.", "Ändern Sie alle Geheimnisse und Passwörter in Ihren Umgebungsvariablen.", "Prüfen Sie Ihren Code und Ihr Dockerfile.", "Stellen Sie das Projekt nach den Korrekturen erneut bereit."],
    appeal: (c) => `Zur Reaktivierung des Projekts eröffnen Sie ein Support-Ticket im Panel oder schreiben Sie an ${c}. Ihre Anfrage wird geprüft, Sie können Einspruch einlegen.`,
    button: "Zum Dashboard",
  },
  fr: {
    subject: (p) => `Activité inhabituelle détectée dans votre projet « ${p} »`,
    greet: (n) => (n ? `Bonjour ${n},` : "Bonjour,"),
    why: "Cela arrive souvent lorsqu'une personne accède à l'application de l'extérieur via une dépendance obsolète ou une clé secrète divulguée.",
    stepsTitle: "Étapes recommandées",
    steps: ["Mettez à jour vos dépendances et vérifiez-les pour détecter des vulnérabilités connues.", "Changez tous les secrets et mots de passe de vos variables d'environnement.", "Vérifiez votre code et votre Dockerfile.", "Redéployez le projet une fois les correctifs appliqués."],
    appeal: (c) => `Pour réactiver le projet, ouvrez un ticket d'assistance depuis le panneau ou écrivez à ${c}. Votre demande sera examinée et vous pouvez contester cette décision.`,
    button: "Ouvrir le panneau",
  },
  zh: {
    stepsTitle: "建议的后续步骤",
    button: "打开控制台",
  },
};

export function normalizeNoticeLang(lang) {
  const l = String(lang || "").toLowerCase().slice(0, 2);
  return NOTICE_LANGS.includes(l) ? l : "en";
}

const clean = (v, max) => String(v ?? "").replace(/[\r\n<>]/g, " ").trim().slice(0, max);

/** Mail ve panel için ortak içerik üretir. Proje adı kısaltılıp temizlenir; başka veri alınmaz. */
export function buildCompromiseNotice({ lang, name, projectName, supportEmail, panelUrl }) {
  const c = COPY[normalizeNoticeLang(lang)];
  const project = clean(projectName, 80) || "-";
  const contact = clean(supportEmail, 120) || "support@deployvera.com";
  return {
    lang: normalizeNoticeLang(lang),
    subject: c.subject(project),
    greeting: c.greet(clean(name, 60)),
    paragraphs: [c.intro(project), c.why],
    stepsTitle: c.stepsTitle,
    steps: c.steps,
    appeal: c.appeal(contact),
    buttonLabel: c.button,
    url: panelUrl,
  };
}

/**
 * Ücretli müşteri: güvenlik kuralı eşleşti, hesap/hizmet askıya alınmadı. 24 saat içinde düzeltilmezse YALNIZ bu
 * dağıtım durdurulur. Kural kodu sahibe gösterilir (neyin düzeltileceği belli olsun); kanıt/dosya içeriği gösterilmez.
 */
const GRACE_COPY = {
  tr: {
    subject: (p) => `"${p}" projeniz 24 saat içinde düzeltilmezse durdurulacak`,
    greet: (n) => (n ? `Merhaba ${n},` : "Merhaba,"),
    intro: (p, r) => `"${p}" uygulamanızda DeployVera kullanım kurallarına aykırı bir içerik saptandı (kural: ${r}). Hesabınız ve hizmetiniz etkin; uygulamanız şu anda çalışmaya devam ediyor, ancak yeni derlemeler engellendi.`,
    deadline: (d) => `Sorun ${d} tarihine (UTC) kadar düzeltilmezse yalnızca bu dağıtım durdurulacak. Diğer projeleriniz ve hizmetiniz etkilenmez.`,
    stepsTitle: "Yapmanız gerekenler",
    steps: ["Depodaki ilgili kodu/yapılandırmayı (Dockerfile, başlatma betikleri, bağımlılıklar) kaldırın veya düzeltin.", "Değişikliği aynı dala gönderin; süre dolunca depo yeniden taranır.", "Bunun bir yanlış alarm olduğunu düşünüyorsanız süre dolmadan bize yazın."],
    appeal: (c) => `Sorularınız veya itirazınız için panelden destek talebi açabilir ya da ${c} adresine yazabilirsiniz.`,
  },
  en: {
    subject: (p) => `Your project "${p}" will be stopped unless fixed within 24 hours`,
    greet: (n) => (n ? `Hello ${n},` : "Hello,"),
    intro: (p, r) => `We found content in your application "${p}" that violates the DeployVera acceptable use policy (rule: ${r}). Your account and service remain active and the application keeps running for now, but new builds are blocked.`,
    deadline: (d) => `If this is not fixed by ${d} (UTC), only this deployment will be stopped. Your other projects and your service are not affected.`,
    stepsTitle: "What to do",
    steps: ["Remove or fix the related code/configuration in the repository (Dockerfile, start scripts, dependencies).", "Push the change to the same branch; the repository is scanned again when the time is up.", "If you believe this is a false alarm, contact us before the deadline."],
    appeal: (c) => `For questions or an appeal, open a support ticket from the panel or write to ${c}.`,
    button: "Open Dashboard",
  },
  de: {
    subject: (p) => `Ihr Projekt "${p}" wird angehalten, wenn es nicht innerhalb von 24 Stunden behoben wird`,
    greet: (n) => (n ? `Hallo ${n},` : "Hallo,"),
    deadline: (d) => `Wird dies nicht bis ${d} (UTC) behoben, wird nur diese Bereitstellung angehalten. Ihre anderen Projekte und Ihr Dienst sind nicht betroffen.`,
    stepsTitle: "Was zu tun ist",
    steps: ["Entfernen oder korrigieren Sie den betreffenden Code bzw. die Konfiguration im Repository (Dockerfile, Startskripte, Abhängigkeiten).", "Pushen Sie die Änderung in denselben Branch; nach Ablauf der Frist wird das Repository erneut geprüft.", "Wenn Sie einen Fehlalarm vermuten, kontaktieren Sie uns vor Fristablauf."],
    appeal: (c) => `Für Fragen oder Einspruch eröffnen Sie ein Support-Ticket im Panel oder schreiben Sie an ${c}.`,
    button: "Zum Dashboard",
  },
  fr: {
    subject: (p) => `Votre projet « ${p} » sera arrêté s'il n'est pas corrigé sous 24 heures`,
    greet: (n) => (n ? `Bonjour ${n},` : "Bonjour,"),
    intro: (p, r) => `Nous avons trouvé dans votre application « ${p} » un contenu contraire à la politique d'utilisation de DeployVera (règle : ${r}). Votre compte et votre service restent actifs et l'application continue de fonctionner pour l'instant, mais les nouveaux builds sont bloqués.`,
    deadline: (d) => `Si ce n'est pas corrigé avant le ${d} (UTC), seul ce déploiement sera arrêté. Vos autres projets et votre service ne sont pas concernés.`,
    stepsTitle: "Que faire",
    steps: ["Supprimez ou corrigez le code/la configuration concerné(e) dans le dépôt (Dockerfile, scripts de démarrage, dépendances).", "Poussez la modification sur la même branche ; le dépôt sera de nouveau analysé à l'échéance.", "Si vous pensez qu'il s'agit d'une fausse alerte, contactez-nous avant l'échéance."],
    appeal: (c) => `Pour toute question ou contestation, ouvrez un ticket d'assistance depuis le panneau ou écrivez à ${c}.`,
    button: "Ouvrir le panneau",
  },
  zh: {
    appeal: (c) => `如有疑问或申诉，请在控制台提交工单或发送邮件至 ${c}。`,
    button: "打开控制台",
  },
};

export function buildPaidGraceNotice({ lang, name, projectName, ruleCode, deadline, supportEmail, panelUrl }) {
  const l = normalizeNoticeLang(lang);
  const c = GRACE_COPY[l];
  const project = clean(projectName, 80) || "-";
  const rule = /^[A-Z0-9_]{1,80}$/.test(String(ruleCode || "")) ? String(ruleCode) : "-";
  const when = new Date(deadline);
  const deadlineText = Number.isFinite(when.getTime()) ? when.toISOString().slice(0, 16).replace("T", " ") : "-";
  return {
    lang: l,
    subject: c.subject(project),
    greeting: c.greet(clean(name, 60)),
    paragraphs: [c.intro(project, rule), c.deadline(deadlineText)],
    stepsTitle: c.stepsTitle,
    steps: c.steps,
    appeal: c.appeal(clean(supportEmail, 120) || "support@deployvera.com"),
    buttonLabel: c.button,
    url: panelUrl,
  };
}

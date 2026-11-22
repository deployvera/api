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

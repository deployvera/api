// Askıdaki hesap: "7 gün sonra verilerin silinecek" uyarısı (5 dil). Faturalar ve hesap kaydı silinmez.
export const PURGE_LANGS = ["tr", "en", "de", "fr", "zh"];
const LOCALES = { tr: "tr-TR", en: "en-US", de: "de-DE", fr: "fr-FR", zh: "zh-CN" };

export function purgeWarningCopy({ lang, firstName = "", purgeAfter }) {
  const L = PURGE_LANGS.includes(lang) ? lang : "en";
  let date = "";
  try { date = new Intl.DateTimeFormat(LOCALES[L], { dateStyle: "long", timeZone: "Europe/Istanbul" }).format(new Date(purgeAfter)); } catch { date = ""; }
  const hi = (a, b) => (firstName ? `${a} ${firstName}${b}` : `${a}${b}`);
  const T = {
    tr: {
      subject: "Askıdaki hesabınızın verileri 7 gün sonra silinecek",
      greeting: hi("Merhaba", ","),
      lead: "DeployVera hesabınız askıya alınmış durumda.",
      body: `${date ? `${date} tarihinde` : "7 gün sonra"} hesabınızdaki tüm uygulamalar, veritabanları ve dosyalar kalıcı olarak silinecek. Silinen veriler geri getirilemez. Faturalarınız yasal saklama süresi boyunca korunur.`,
      action: "Bunun bir hata olduğunu düşünüyorsanız ya da verilerinizi almak istiyorsanız bu tarihten önce bu e-postaya yanıt verin ya da panelden destek talebi açın. İtirazınız incelenene kadar silme yapılmaz.",
      sign: "DeployVera",
    },
    en: {
      subject: "Your suspended account's data will be deleted in 7 days",
      greeting: hi("Hi", ","),
      lead: "Your DeployVera account is suspended.",
      body: `${date ? `On ${date}` : "In 7 days"}, all apps, databases and files in your account will be permanently deleted. Deleted data cannot be recovered. Your invoices are kept for the legal retention period.`,
      action: "If you think this is a mistake or you want to retrieve your data, reply to this email or open a support ticket before that date. Nothing is deleted while your appeal is reviewed.",
      sign: "DeployVera",
    },
    de: {
      subject: "Die Daten Ihres gesperrten Kontos werden in 7 Tagen gelöscht",
      greeting: hi("Hallo", ","),
      lead: "Ihr DeployVera-Konto ist gesperrt.",
      body: `${date ? `Am ${date}` : "In 7 Tagen"} werden alle Apps, Datenbanken und Dateien in Ihrem Konto dauerhaft gelöscht. Gelöschte Daten können nicht wiederhergestellt werden. Ihre Rechnungen bewahren wir für die gesetzliche Frist auf.`,
      action: "Wenn Sie glauben, dass es sich um einen Fehler handelt, oder Ihre Daten sichern möchten, antworten Sie vor diesem Datum auf diese E-Mail oder eröffnen Sie ein Support-Ticket. Solange Ihr Einspruch geprüft wird, wird nichts gelöscht.",
      sign: "DeployVera",
    },
    fr: {
      subject: "Les données de votre compte suspendu seront supprimées dans 7 jours",
      greeting: hi("Bonjour", ","),
      lead: "Votre compte DeployVera est suspendu.",
      body: `${date ? `Le ${date}` : "Dans 7 jours"}, toutes les applications, bases de données et fichiers de votre compte seront définitivement supprimés. Les données supprimées ne peuvent pas être récupérées. Vos factures sont conservées pendant la durée légale.`,
      action: "Si vous pensez qu'il s'agit d'une erreur ou souhaitez récupérer vos données, répondez à cet e-mail ou ouvrez un ticket avant cette date. Rien n'est supprimé pendant l'examen de votre demande.",
      sign: "DeployVera",
    },
    zh: {
      subject: "账户已暂停：数据将在 7 天后删除",
      greeting: hi("你好", "，"),
      lead: "你的 DeployVera 账户已被暂停。",
      body: `${date ? `${date}` : "7 天后"}，你账户中的所有应用、数据库和文件将被永久删除，删除后无法恢复。你的发票将在法定保存期内保留。`,
      action: "如果你认为这是误操作，或希望取回数据，请在该日期前回复此邮件或提交工单。在审核你的申诉期间不会删除任何数据。",
      sign: "DeployVera",
    },
  }[L];
  return { lang: L, date, ...T };
}

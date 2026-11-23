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
      sign: "DeployVera",
    },
    en: {
      subject: "Your suspended account's data will be deleted in 7 days",
      greeting: hi("Hi", ","),
      lead: "Your DeployVera account is suspended.",
      body: `${date ? `On ${date}` : "In 7 days"}, all apps, databases and files in your account will be permanently deleted. Deleted data cannot be recovered. Your invoices are kept for the legal retention period.`,
      sign: "DeployVera",
    },
    de: {
      subject: "Die Daten Ihres gesperrten Kontos werden in 7 Tagen gelöscht",
      greeting: hi("Hallo", ","),
      lead: "Ihr DeployVera-Konto ist gesperrt.",
      sign: "DeployVera",
    },
    fr: {
      subject: "Les données de votre compte suspendu seront supprimées dans 7 jours",
      greeting: hi("Bonjour", ","),
      lead: "Votre compte DeployVera est suspendu.",
      body: `${date ? `Le ${date}` : "Dans 7 jours"}, toutes les applications, bases de données et fichiers de votre compte seront définitivement supprimés. Les données supprimées ne peuvent pas être récupérées. Vos factures sont conservées pendant la durée légale.`,
      sign: "DeployVera",
    },
    zh: {
      sign: "DeployVera",
    },
  }[L];
}

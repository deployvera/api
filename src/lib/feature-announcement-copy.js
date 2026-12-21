/**
 * Özellik duyurusu metinleri (yönetici MCP `send_error_tracking_announcement`): SABİT, 5 dil (tr/en/de/fr/zh), bilinmeyen dil en'e düşer.
 * Metin serbest girdi almaz; kod değişirse `announcementCopyHash` değişir ve bekleyen onaylar APPROVAL_MISMATCH olur.
 * Kaynak metin: user-panel/docs/DUYURU-HATA-TAKIBI-2026-12-08.md. Düğme etiketi duyuru metnine eklenmiş tek ek dizgedir.
 */
import crypto from "node:crypto";

export const ERROR_TRACKING_ANNOUNCEMENT_KEY = "error-tracking-2026-12";
export const ANNOUNCEMENT_LANGS = ["tr", "en", "de", "fr", "zh"];

const ERROR_TRACKING = {
  path: "/clientarea/services",
  copy: {
    tr: {
      subject: "Uygulama hatalarınızı artık DeployVera'da görün",
      greeting: "Merhaba,",
      blocks: [
        "DeployVera'ya hata takibi eklendi. Deneme sürenizde ve ücretli planlarda servis sayfanızdan tek tıkla açabilirsiniz. Uygulamanızdaki hatalar panelde yığın izi ve tekrar sayısıyla listelenir; yeni bir hata olduğunda size e-posta gelir. Sentry SDK'ları ile uyumludur (Node.js, Python, PHP, tarayıcı JavaScript).",
        "Kullanmak için: Panel → Servis → Hata takibi → Aç.",
      ],
      closing: ["İyi çalışmalar,", "DeployVera"],
      button: "Servislerimi aç",
    },
    en: {
      subject: "See your application errors inside DeployVera",
      greeting: "Hello,",
      blocks: [
        "Error tracking is now part of DeployVera. During your trial and on paid plans you can turn it on from your service page with one click. Errors from your application are listed in the panel with stack traces and counts, and you get an email when a new error appears. It works with Sentry SDKs (Node.js, Python, PHP, browser JavaScript).",
        "To use it: Panel → Service → Error tracking → Turn on.",
      ],
      closing: ["Best regards,", "DeployVera"],
      button: "Open my services",
    },
    de: {
      subject: "Fehler Ihrer Anwendung sehen Sie jetzt direkt in DeployVera",
      greeting: "Hallo,",
      blocks: [
        "In DeployVera gibt es jetzt eine Fehlerverfolgung. Während Ihrer Testphase und in bezahlten Tarifen schalten Sie sie auf der Seite Ihres Dienstes mit einem Klick ein. Fehler Ihrer Anwendung erscheinen im Panel mit Stacktrace und Häufigkeit, und bei einem neuen Fehler erhalten Sie eine E-Mail. Kompatibel mit Sentry-SDKs (Node.js, Python, PHP, Browser-JavaScript).",
        "So geht es: Panel → Dienst → Fehlerverfolgung → Einschalten.",
      ],
      closing: ["Viele Grüße", "DeployVera"],
      button: "Meine Dienste öffnen",
    },
    fr: {
      subject: "Consultez les erreurs de votre application directement dans DeployVera",
      greeting: "Bonjour,",
      blocks: [
        "Le suivi des erreurs est désormais disponible dans DeployVera. Pendant votre période d'essai et avec les offres payantes, vous l'activez en un clic depuis la page de votre service. Les erreurs de votre application s'affichent dans le panneau avec la trace d'appels et le nombre d'occurrences, et vous recevez un e-mail à chaque nouvelle erreur. Compatible avec les SDK Sentry (Node.js, Python, PHP, JavaScript navigateur).",
        "Pour l'utiliser : Panneau → Service → Suivi des erreurs → Activer.",
      ],
      closing: ["Cordialement,", "DeployVera"],
      button: "Ouvrir mes services",
    },
    zh: {
      subject: "应用报错，现在可以直接在 DeployVera 里看",
      greeting: "你好，",
      blocks: [
        "DeployVera 现已提供错误追踪。在试用期内以及付费套餐中，你可以在服务页面一键开启。应用中的错误会连同堆栈信息和次数显示在控制面板中，出现新错误时你会收到电子邮件。兼容 Sentry SDK（Node.js、Python、PHP、浏览器 JavaScript）。",
        "使用方法：控制面板 → 服务 → 错误追踪 → 开启。",
      ],
      closing: ["祝顺利", "DeployVera"],
      button: "打开我的服务",
    },
  },
};

export const ANNOUNCEMENTS = { [ERROR_TRACKING_ANNOUNCEMENT_KEY]: ERROR_TRACKING };

export const isAnnouncementKey = (key) => Object.hasOwn(ANNOUNCEMENTS, String(key));

/** Dil -> sabit metin ({ subject, greeting, blocks, closing, button, url }); bilinmeyen dil en. Bilinmeyen anahtar: null. */
export function announcementCopy(key, lang, panel = "https://deployvera.com") {
  if (!isAnnouncementKey(key)) return null;
  const entry = ANNOUNCEMENTS[key];
  const code = String(lang ?? "").trim().toLowerCase().split(/[-_]/)[0];
  const copy = entry.copy[ANNOUNCEMENT_LANGS.includes(code) ? code : "en"];
  return { ...copy, url: `${String(panel).replace(/\/+$/, "")}${entry.path}` };
}

/** Düz metin sürümü (onay sayfası önizlemesi ve e-postanın text parçası): konu hariç gövde + bağlantı. */
export function announcementText(copy) {
  return [copy.greeting, ...copy.blocks, `${copy.button}: ${copy.url}`, copy.closing.join("\n")].join("\n\n");
}

/** Tüm dillerin sabit metninin özeti: onay hash'ine girer (metin değişirse eski onay geçersiz). */
export function announcementCopyHash(key) {
  if (!isAnnouncementKey(key)) return null;
  const entry = ANNOUNCEMENTS[key];
  return crypto.createHash("sha256").update(JSON.stringify({ key, path: entry.path, copy: entry.copy })).digest("hex").slice(0, 32);
}

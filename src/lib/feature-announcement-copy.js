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
      greeting: "Merhaba,",
      blocks: [
        "Kullanmak için: Panel → Servis → Hata takibi → Aç.",
      ],
      closing: ["İyi çalışmalar,", "DeployVera"],
      button: "Servislerimi aç",
    },
    en: {
      subject: "See your application errors inside DeployVera",
      greeting: "Hello,",
      blocks: [
        "To use it: Panel → Service → Error tracking → Turn on.",
      ],
      closing: ["Best regards,", "DeployVera"],
      button: "Open my services",
    },
    de: {
      greeting: "Hallo,",
      blocks: [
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
      blocks: [
        "使用方法：控制面板 → 服务 → 错误追踪 → 开启。",
      ],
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

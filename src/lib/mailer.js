import { upgradeOfferForMail } from "./upgrade-discount.js";
import { UPSELL_LANGS, currencyForLang, upsellCopy, upsellOrderUrl } from "./upgrade-upsell-copy.js";
import { trialEndValueCopy } from "./trial-end-value-copy.js";
import { resourceLimitCopy } from "./resource-limit-copy.js";
import { milestoneCopy } from "./user-milestone-copy.js";
import { firstLiveCopy } from "./first-live-copy.js";
import { purgeWarningCopy } from "./suspended-purge-copy.js";
import { invoiceBreakdown, discountLabel, listPriceLabel, hasDiscountAmount } from "./invoice-breakdown.js";
import { recoveryCopy } from "./billing-recovery-copy.js";
import nodemailer from "nodemailer";
import dotenv from "dotenv";
import emailFeedbackStore from "./email-feedback-store.js";
import { createGuardedSmtpSender, smtpDeliverySettings } from "./mail-delivery.js";
import emailOutbox, { maskRecipient } from "./email-outbox.js";
import { normalizeMailLang, recipientMailLang } from "./mail-language.js";
import { upgradeOfferCopy, upgradeOfferFollowupCopy, upgradeOfferText, offerSignatureHtml } from "./upgrade-offer-copy.js";
import { onboardingNudgeMail } from "./onboarding-nudge-copy.js";
import { unsubscribeUrl as newsletterUnsubscribeUrl, unsubscribeToken as newsletterUnsubscribeToken, normalizeEmail as newsletterNormalizeEmail } from "./newsletter-content.js";
import { announcementCopy, announcementText } from "./feature-announcement-copy.js";
import { marketingBlockReason } from "./email-quality.js";
import sqlDefault from "../config/db.js";
import { internalBrandName, internalBrandText, internalPanelOrigin, isUndeliverableAddress } from "./internal-mode.js";
import { adminPanelOrigin } from "./tailnet-auth.js";

const publicAppOrigin = () => PANEL;

dotenv.config();

/**
 * E-posta gönderimi.
 *
 * OTP kodu buradan gidiyor; yapılandırma eksikse kod yalnızca sunucu
 * günlüğüne düşüyor. Bu, geliştirmede işi kolaylaştırıyor ama üretimde
 * kimsenin kayıt olamaması demek — bu yüzden yapılandırma eksikken
 * `NODE_ENV=production` ise açılışta yüksek sesle uyarıyoruz.
 */

const INTERNAL_MODE = process.env.INTERNAL_MODE === "true";
const HOST = INTERNAL_MODE ? process.env.SMTP_HOST_ALT || process.env.SMTP_HOST : process.env.SMTP_HOST;
const USER = INTERNAL_MODE ? process.env.MAIL_USER_ALT || process.env.SMTP_USER : process.env.SMTP_USER;
const PASS = INTERNAL_MODE ? process.env.MAIL_PASS_ALT || process.env.SMTP_PASS : process.env.SMTP_PASS;
/** "Ad <adres@alan>" ya da çıplak adres verilse de yalnız adresi döndürür (Internal: ortamdaki eski ad yok sayılır). */
export function bareMailAddress(value) {
  const raw = String(value ?? "").trim();
  const angle = raw.match(/<([^<>]+)>/);
  return (angle ? angle[1] : raw).trim().replace(/^["']|["']$/g, "");
}
const FROM = INTERNAL_MODE
  ? bareMailAddress(process.env.MAIL_FROM_ADDRESS_ALT || process.env.MAIL_FROM)
  : process.env.MAIL_FROM;
// Internal: görünen gönderen adı HER ZAMAN INTERNAL_BRAND_NAME'dir; ortamdaki ad ("Remote Internal" vb.) yok sayılır.
const FROM_NAME = INTERNAL_MODE
  ? internalBrandName()
  : process.env.MAIL_FROM_NAME || "DeployVera";
const SMTP_PORT = INTERNAL_MODE ? process.env.SMTP_PORT_ALT || process.env.SMTP_PORT : process.env.SMTP_PORT;
const SMTP_SECURE = INTERNAL_MODE
  ? process.env.SMTP_SECURE_ALT == null
    ? Number(SMTP_PORT || 587) === 465
    : process.env.SMTP_SECURE_ALT !== "false"
  : process.env.SMTP_SECURE !== "false";
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL;

export function replyToFor(kind, env = process.env) {
  if (env.INTERNAL_MODE === "true") {
    // Internal: yanıt adresi yalnız Internal ortamından gelir; tanımlı değilse Reply-To hiç eklenmez (DeployVera adresine düşülmez).
    return String(env.INTERNAL_SUPPORT_EMAIL || env.INTERNAL_REPLY_TO_EMAIL || "").trim() || null;
  }
  if (kind === "manual") {
    return env.MANUAL_REPLY_TO_EMAIL || "founder@deployvera.com";
  }
  return env.SUPPORT_EMAIL || "support@deployvera.com";
}

const SUPPORT_EMAIL = replyToFor("system");
const MANUAL_REPLY_TO_EMAIL = replyToFor("manual");

function senderHeaders(replyTo = SUPPORT_EMAIL, name = FROM_NAME) {
  return {
    from: { name, address: FROM },
    ...(replyTo ? { replyTo } : {}),
  };
}

export const isConfigured = () => Boolean(HOST && USER && PASS && FROM);

/**
 * Geliştirmede gerçek posta gönderilecek alan adları.
 *
 * Neden var: test hesapları uydurma adreslerle açılıyor ve o adreslerin
 * alan adı BAŞKASINA AİT gerçek bir alan adı olabiliyor. O durumda posta
 * gerçekten yola çıkıyor, yabancı bir sunucuya varıyor ve geri dönüyor.
 * Geri dönen her posta gönderim itibarını düşürüyor; SES belli bir oranın
 * üstünde hesabı askıya alıyor.
 *
 * Liste doluyken yalnızca bu alan adlarına gerçek gönderim yapılıyor,
 * kalanı günlüğe yazılıyor. Üretimde boş bırakılır (herkese gider).
 */
const ALLOWED_DOMAINS = (process.env.MAIL_ALLOWED_DOMAINS || "")
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);

function isDeliverable(to) {
  // Internal: yönetici açımlı hesapların sentetik (.invalid) adresine posta gitmez.
  if (INTERNAL_MODE && isUndeliverableAddress(to)) return false;
  if (ALLOWED_DOMAINS.length === 0) return true;
  const domain = String(to).split("@")[1]?.toLowerCase();
  return Boolean(domain && ALLOWED_DOMAINS.includes(domain));
}

const { configurationSet, rateLimit: smtpRateLimit, suppressionEnabled } = smtpDeliverySettings();
const sendSmtpMail = createGuardedSmtpSender({
  getTransporter,
  isSuppressed: (hash) => suppressionEnabled ? emailFeedbackStore.isSuppressed(hash) : false,
  configurationSet,
});


/** Internal kurulumunda hiç gönderilmeyen ticari e-posta türleri (fatura, ödeme, deneme, yükseltme, davet indirimi). */
const INTERNAL_COMMERCIAL_MAIL_KINDS = new Set([
  "invoice_issued", "invoice_paid", "invoice_overdue", "invoice_suspended", "complimentary_expiry", "complimentary_revoked",
  "freemium_upsell", "upgrade_offer", "upgrade_offer_followup", "feature_announcement", "resource_limit",
  "first_deploy_review", "referral_invite_prompt", "referral_joined",
  "admin_service_order", "admin_trial_started", "admin_billing_event", "billing_recovery",
]);
export const isInternalCommercialMailKind = (kind) => INTERNAL_COMMERCIAL_MAIL_KINDS.has(String(kind));

/**
 * Merkezi izleme sarmalayıcısı: her gönderimin sonucu email_outbox'a düşer
 * (adres yok; hash + alan adı + sabit hata kodu). Davranış değişmez: hata aynen
 * fırlatılır, kayıt ateşle-unut yapılır ve istek yolunu bekletmez.
 * `meta`: { userId, context, retryOf } (kişisel olmayan başvurular).
 */
async function sendTracked(kind, options, meta = {}) {
  if (INTERNAL_MODE) {
    // Workspacede hiçbir şey ücretli değildir: fatura, ödeme, deneme, yükseltme ve davet e-postaları son kapıda düşer.
    if (isInternalCommercialMailKind(kind)) {
      emailOutbox.record({ kind, to: options.to, code: "INTERNAL_COMMERCIAL_MAIL_SUPPRESSED", ...meta });
      return { skipped: true, reason: "internal_commercial_mail" };
    }
    // Yönlendirilemeyen sentetik adrese (<kullanıcı>@users.invalid) posta gitmez.
    if (isUndeliverableAddress(options.to)) {
      emailOutbox.record({ kind, to: options.to, code: "MAIL_ADDRESS_UNDELIVERABLE", ...meta });
      return { skipped: true, reason: "undeliverable_address" };
    }
    options = brandInternalMail(options);
  }
  try {
    const info = await sendSmtpMail(options);
    emailOutbox.record({ kind, to: options.to, messageId: info?.messageId, ...meta });
    return info;
  } catch (error) {
    emailOutbox.record({ kind, to: options.to, error, ...meta });
    throw error;
  }
}

/** Internal kurulumu: konu, düz metin ve HTML'deki marka adı/bağlantıları kurulumun adıyla değiştirir (gönderimden hemen önce). */
export function brandInternalMail(options, { brand = internalBrandName(), origin = internalPanelOrigin() } = {}) {
  const rewrite = (value) => internalBrandText(value, { brand, origin });
  // Gönderen adı her zaman kurulumun adıdır (adres korunur); nodemailer ö gibi harfleri RFC 2047 ile kodlar.
  const fromAddress = bareMailAddress(options.from && typeof options.from === "object" ? options.from.address : options.from);
  const sender = fromAddress ? { name: brand, address: fromAddress } : options.from;
  const branded = {
    ...options,
    from: sender,
    subject: rewrite(options.subject),
    text: rewrite(options.text),
    html: rewrite(options.html),
  };
  // Başlıklar (List-Unsubscribe vb.) ve ek adları da markalanır.
  if (options.headers && typeof options.headers === "object") {
    branded.headers = Object.fromEntries(Object.entries(options.headers).map(([k, v]) => [k, typeof v === "string" ? rewrite(v) : v]));
  }
  if (Array.isArray(options.attachments)) {
    branded.attachments = options.attachments.map((a) => (a && typeof a.filename === "string" ? { ...a, filename: rewrite(a.filename) } : a));
  }
  // Reply-To eski marka adresi taşıyorsa (ör. ...@deployvera.com) hiç gönderilmez; adres ortamdaki Internal değerinden gelmelidir.
  const replyAddress = bareMailAddress(options.replyTo && typeof options.replyTo === "object" ? options.replyTo.address : options.replyTo);
  if (replyAddress && /deployvera|veyra/i.test(replyAddress)) delete branded.replyTo;
  return branded;
}

/** Gönderilemeyen (yapılandırma/izin listesi) durumları da kayda geçirir; true dönerse çağıran erken çıkar. */
function notConfigured(kind, to, meta = {}) {
  if (isConfigured()) return false;
  emailOutbox.record({ kind, to, code: "MAIL_NOT_CONFIGURED", ...meta });
  return true;
}
function notDeliverable(kind, to, meta = {}) {
  if (isDeliverable(to)) return false;
  emailOutbox.record({ kind, to, code: "MAIL_DOMAIN_NOT_ALLOWED", ...meta });
  return true;
}
const undelivered = (kind, to, meta = {}) => notConfigured(kind, to, meta) || notDeliverable(kind, to, meta);

/**
 * Bastırma listesi kontrolü (SES bounce/complaint + operatör listesi). Zamanlanmış/pazarlama
 * türlerinden önce çağrılır; MAIL_SUPPRESSION_ENABLED'dan bağımsızdır. true: gönderme.
 */
export async function isRecipientSuppressed(to) {
  return emailOutbox.isSuppressed(to);
}

/**
 * Pazarlama/duyuru/upsell postası kapısı (karar 2026-11-23). Geçici alan adı, askıda/yasaklı hesap, doğrulanmamış adres,
 * aynı /24'ten >= 3 kayıt ve toplu alan adı alıcılarına gönderilmez; SKIPPED_SUPPRESSED olarak kaydedilir.
 * YALNIZ pazarlama türlerinde çağrılır; OTP, şifre sıfırlama, güvenlik/giriş uyarısı, fatura ve askı bildirimi bu kapıdan geçmez.
 * `deps.db`: testlerde sahte veritabanı.
 */
export async function marketingMailBlocked(kind, to, meta = {}, deps = {}) {
  const reason = await marketingBlockReason(to, { db: deps.db ?? sqlDefault });
  if (!reason) return null;
  emailOutbox.record({ kind, to, code: "MAIL_RECIPIENT_SUPPRESSED", ...meta });
  return reason;
}

/** Bastırma listesi (SES/operatör) VEYA pazarlama kapısı: zamanlanmış pazarlama işleri varsayılan olarak bunu kullanır. */
export async function isMarketingRecipientBlocked(to, deps = {}) {
  if (await emailOutbox.isSuppressed(to)) return true;
  return Boolean(await marketingBlockReason(to, { db: deps.db ?? sqlDefault }));
}

/** Bastırılmış alıcı için gönderilmeyen denemeyi kayda geçirir. */
export function recordSuppressedSkip(kind, to, meta = {}) {
  emailOutbox.record({ kind, to, code: "MAIL_RECIPIENT_SUPPRESSED", ...meta });
}

/** Gönderim öncesi başarısız kaydı (ör. alan adı posta almıyor) yazar. */
export function recordFailedAttempt(kind, to, code, meta = {}) {
  emailOutbox.record({ kind, to, code, ...meta });
}

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;

  transporter = nodemailer.createTransport({
    host: HOST,
    port: Number(SMTP_PORT || 465),
    secure: SMTP_SECURE,
    auth: { user: USER, pass: PASS },
    // SES tek bağlantıda çok sayıda mesaja izin veriyor; havuzlamak
    // kayıt yoğunluğunda el sıkışma maliyetini düşürüyor.
    pool: true,
    maxConnections: 3,
    // Per-process pacing; keep the aggregate below the SES account quota.
    rateDelta: 1000,
    rateLimit: smtpRateLimit,
  });

  return transporter;
}

/** Açılışta bağlantıyı bir kez sınar. Başarısızlık sunucuyu düşürmez. */
export async function verifyConnection() {
  if (!isConfigured()) {
    const message =
      "[mail] SMTP yapılandırılmamış — OTP kodları yalnızca günlüğe yazılacak";
    if (process.env.NODE_ENV === "production") console.error(`${message} (ÜRETİMDE KAYIT ÇALIŞMAZ)`);
    else console.warn(message);
    return false;
  }

  try {
    await getTransporter().verify();
    console.log(`[mail] SMTP hazır: ${HOST}`);
    if (ALLOWED_DOMAINS.length > 0) {
      console.log(`[mail] gerçek gönderim yalnızca: ${ALLOWED_DOMAINS.join(", ")}`);
    }
    return true;
  } catch (error) {
    console.error(`[mail] SMTP bağlantısı doğrulanamadı: ${error.message}`);
    return false;
  }
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );

/**
 * E-posta renkleri — "Nova" markası.
 *
 * E-postalar HER ZAMAN koyu Nova temasıyla gider; panel temasına (light/dark/
 * auto) bağlı değildir. `theme` parametresi geriye dönük uyumluluk için kabul
 * edilir ama görünümü değiştirmez. `color-scheme: dark` meta etiketleri
 * istemcilerin renkleri tersine çevirmesini engeller.
 *
 * Tüm stiller SATIR İÇİ yazılır: birçok istemci <style> bloğunu atar. <style>
 * yalnızca küçük ekranlarda iç boşluğu daraltmak için vardır.
 */
const NOVA = {
  page: "#06080b",
  card: "#0e1217",
  border: "#1b2028",
  borderStrong: "#2e3541",
  text: "#f2f5f7",
  muted: "#aab3bd", // gövde metni (posta istemcilerinde okunur kalsın diye #8d98a5'ten açık)
  label: "#8d98a5",
  subtle: "#7b8693",
  codeBg: "#06080b",
  lime: "#c6f35c",
  limeText: "#0c1305",
};
const PALETTES = { light: NOVA, dark: NOVA };

const SEVERITY = { default: NOVA.lime, danger: "#ef5b5b", warning: "#f5a524", success: "#3ecf8e", info: "#5aa9ff" };
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,'SF Mono',Menlo,Consolas,monospace";

// Logo: PNG (2x, 88x88 piksel; 44x44 gösterilir). Dosya ön yüzün
// public/brand/misc/ klasöründe de yayımlanmalıdır; kaynak kopyası bu depoda
// assets/brand/ altında durur. Kendi sunucusunda çalışan kurulum MAIL_LOGO_URL
// ile kendi adresini verebilir.
// Internal kurulumunda DeployVera simgesi kullanılmaz: MAIL_LOGO_URL verilmediyse logo hiç gösterilmez.
const EMAIL_LOGO_URL = process.env.MAIL_LOGO_URL || (INTERNAL_MODE ? "" : "https://deployvera.com/brand/misc/deployvera-email-icon-nova-88.png");

/** Ayrıntı tablosunun bir satırı: solda etiket, yanında değer. İkisi de hazır HTML alır (kaçış çağıranda). */
function detailRow(c, labelHtml, valueHtml, { mono = false } = {}) {
  const cell = `border-bottom:1px solid ${c.border};vertical-align:top;line-height:1.5;`;
  return `<tr><td class="nb-subtle" width="34%" style="width:34%;padding:11px 16px 11px 0;${cell}font-size:14px;color:${c.label};">${labelHtml}</td><td class="nb-text" style="padding:11px 0;${cell}font-size:${mono ? 13 : 14}px;${mono ? `font-family:${MONO};` : ""}color:${c.text};word-break:break-word;">${valueHtml}</td></tr>`;
}

/** Dolgusu #c6f35c olan, koyu metinli "bulletproof" ana düğme (tablo hücresi + bağlantı). */
function cta(href, labelHtml, c = NOVA) {
  const bg = c.lime;
  const fg = c.limeText;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;">
        <tr><td bgcolor="${bg}" style="background:${bg};border-radius:8px;"><a href="${escapeHtml(href)}" style="display:block;padding:12px 20px;font-family:${SANS};font-size:15px;font-weight:600;line-height:1.2;color:${fg};text-decoration:none;border-radius:8px;"><span style="color:${fg};">${labelHtml}</span></a></td></tr>
      </table>`;
}

/** Öne çıkan tarih/değer kutusu (ör. "Silinme tarihi"). Rengi mailin önem rengidir. */
function dateCallout(c, label, value) {
  const a = c.accent || NOVA.lime;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:20px 0 24px;border-collapse:separate;"><tr>
        <td bgcolor="${NOVA.page}" style="background:${NOVA.page};border:1px solid ${a};border-radius:8px;padding:14px 18px;">
          <div style="font-size:13px;color:${NOVA.label};">${escapeHtml(label)}</div>
          <div style="margin-top:4px;font-family:${SANS};font-size:22px;font-weight:700;line-height:1.3;color:${NOVA.text};">${escapeHtml(value)}</div>
        </td></tr></table>`;
}

/**
 * Gelen kutusu önizlemesi için gizli ön metin (preheader): gövdenin başlıksız düz metni, <body>'nin ilk öğesi.
 * Böylece önizleme marka adıyla değil asıl cümleyle başlar.
 */
export function preheaderHtml(bodyHtml) {
  const text = String(bodyHtml)
    .replace(/<h1[\s\S]*?<\/h1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  if (!text) return "";
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${text}${"&#847;&zwnj;&nbsp;".repeat(20)}</div>`;
}

/**
 * Ortak e-posta iskeleti. `severity` kartın üst şeridini ve rozeti renklendirir
 * (default'ta şerit yoktur); `admin` üst satırda "Yönetici bildirimi" yazdırır.
 */
function layout({ theme = "auto", lang, body, serviceOnly = false, severity = "default", badge = "", admin = false }) {
  void theme;
  const accent = SEVERITY[severity] || SEVERITY.default;
  const base = { ...NOVA, accent };
  const bodyHtml = body(base);
  const stripHtml = severity === "default" ? "" : `<tr><td class="nb-strip" height="4" bgcolor="${accent}" style="height:4px;padding:0;font-size:0;line-height:0;background:${accent};">&nbsp;</td></tr>`;
  const badgeHtml = badge ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;border-collapse:separate;"><tr>
            <td style="padding:4px 12px;border:1px solid ${accent};border-radius:999px;font-size:13px;font-weight:600;line-height:1.4;color:${accent};">${escapeHtml(badge)}</td>
          </tr></table>` : "";

  return `<!doctype html>
<html lang="${normalizeMailLang(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<style>@media only screen and (max-width:480px){.nb-outer{padding:16px 8px !important}.nb-pad{padding:24px 20px !important}}</style>
</head>
<body class="nb-page" bgcolor="${base.page}" style="margin:0;padding:0;background:${base.page};font-family:${SANS};color:${base.muted};">
  ${preheaderHtml(bodyHtml)}
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${base.page}" style="border-collapse:collapse;background:${base.page};">
    <tr><td align="center" class="nb-outer" style="padding:32px 16px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;max-width:600px;border-collapse:collapse;text-align:left;">
        <tr><td style="padding:0 4px 20px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;"><tr>
            ${serviceOnly || !EMAIL_LOGO_URL ? "" : `<td width="32" style="width:32px;padding:0 10px 0 0;vertical-align:middle;"><img src="${escapeHtml(EMAIL_LOGO_URL)}" width="32" height="32" alt="DeployVera" style="display:block;width:32px;height:32px;border:0;border-radius:8px;background:${base.lime};"></td>`}
            <td class="nb-text" style="padding:0;vertical-align:middle;font-family:${SANS};font-size:17px;font-weight:600;color:${base.text};">DeployVera</td>
            ${admin ? `<td class="nb-muted" align="right" style="padding:0 0 0 12px;vertical-align:middle;font-family:${SANS};font-size:13px;line-height:1.4;color:${base.label};text-align:right;">Yönetici bildirimi</td>` : ""}
          </tr></table>
        </td></tr>
        <tr><td style="padding:0;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="nb-card" bgcolor="${base.card}" style="width:100%;background:${base.card};border:1px solid ${base.border};border-radius:12px;border-collapse:separate;overflow:hidden;">
            ${stripHtml}
            <tr><td class="nb-pad" style="padding:32px;font-family:${SANS};">
              ${badgeHtml}
              ${bodyHtml}
            </td></tr>
          </table>
        </td></tr>
        <tr><td class="nb-subtle" style="padding:20px 4px 0;font-family:${SANS};font-size:13px;line-height:1.6;color:${base.subtle};">
          ${INTERNAL_MODE ? internalBrandName() : serviceOnly ? "DeployVera Teknik Destek / Technical Support" : "DeployVera · Push. Deploy. Done."}${SUPPORT_EMAIL ? `<br><a href="mailto:${SUPPORT_EMAIL}" class="nb-muted" style="color:${base.muted};text-decoration:none;">${SUPPORT_EMAIL}</a>` : ""}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** Mail türüne özel rozet etiketleri (5 dil): inbox'ta türü bir bakışta ayırt ettirir. */
const BADGE = {
  suspended: { tr: "Hizmet askıda", en: "Service suspended", de: "Dienst gesperrt", fr: "Service suspendu", zh: "服务已暂停" },
  overdue: { tr: "Ödeme gecikti", en: "Payment overdue", de: "Zahlung überfällig", fr: "Paiement en retard", zh: "付款逾期" },
  purge: { tr: "Silme uyarısı · 7 gün", en: "Deletion notice · 7 days", de: "Löschhinweis · 7 Tage", fr: "Avis de suppression · 7 jours", zh: "删除通知 · 7 天" },
};
const PURGE_DATE_LABEL = { tr: "Silinme tarihi", en: "Deletion date", de: "Löschdatum", fr: "Date de suppression", zh: "删除日期" };
const badgeFor = (kind, lang) => BADGE[kind][normalizeMailLang(lang)] || BADGE[kind].en;

/** Doğrulama kodu şablonu. Düz metin sürümü de gönderiliyor. Sınanabilsin diye dışa açık. */
export function otpTemplate({ otp, minutes, lang, theme }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";

  const title = lang === "zh" ? "验证你的账户" : (lang === "de" ? "Bestätigen Sie Ihr Konto" : lang === "fr" ? "Vérifiez votre compte" : tr ? "Hesabınızı doğrulayın" : "Verify your account");
  const lead = lang === "zh" ? "输入下面的验证码，即可激活你的 DeployVera 账户。" : (lang === "de" ? "Mit dem folgenden Code aktivieren Sie Ihr DeployVera-Konto." : lang === "fr" ? "Saisissez le code ci-dessous pour activer votre compte DeployVera." : tr
    ? "DeployVera hesabınızı açmak için aşağıdaki kodu girin."
    : "Enter the code below to activate your DeployVera account.");
  const expiry = lang === "zh" ? `验证码 ${minutes} 分钟内有效。` : lang === "de" ? `Der Code ist ${minutes} Minuten gültig.` : lang === "fr" ? `Ce code est valable ${minutes} minutes.` : tr ? `Kod ${minutes} dakika geçerli.` : `The code is valid for ${minutes} minutes.`;
  const ignore = lang === "zh" ? "如果不是你本人操作，忽略这封邮件即可。" : (lang === "de" ? "Falls Sie das nicht angefordert haben, können Sie diese E-Mail ignorieren." : lang === "fr" ? "Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail." : tr
    ? "Bu isteği siz yapmadıysanız bu e-postayı yok sayabilirsiniz."
    : "If you didn't request this, you can safely ignore this email.");

  const text = `${title}\n\n${lead}\n\n${otp}\n\n${expiry}\n${ignore}\n`;

  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      <div class="nb-code" style="margin:0 0 24px;padding:20px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;text-align:center;">
        <span class="nb-text" style="font-family:${MONO};font-size:28px;font-weight:600;letter-spacing:0.2em;color:${c.text};" x-apple-data-detectors="false">${escapeHtml(otp)}</span>
      </div>
      <p class="nb-muted" style="margin:0 0 8px;font-size:13px;color:${c.muted};">${escapeHtml(expiry)}</p>
      <p class="nb-subtle" style="margin:0;font-size:13px;color:${c.subtle};">${escapeHtml(ignore)}</p>`,
  });

  return { subject: (lang === "zh" ? `你的验证码：${otp}` : lang === "de" ? `Ihr Bestätigungscode: ${otp}` : lang === "fr" ? `Votre code de vérification : ${otp}` : tr ? `Doğrulama kodunuz: ${otp}` : `Your verification code: ${otp}`), text, html };
}

/**
 * Doğrulama kodunu gönderir.
 *
 * Hata FIRLATIR: kod gönderilemediyse çağıran taraf bunu kullanıcıya
 * söylemeli. Sessizce yutulursa kullanıcı gelmeyecek bir kodu bekler.
 */
export async function sendOtpMail({ to, otp, expiresInSeconds, lang, theme }) {
  lang = await recipientMailLang(to, lang);
  const minutes = Math.max(1, Math.round(expiresInSeconds / 60));
  const { subject, text, html } = otpTemplate({ otp, minutes, lang, theme });

  if (notConfigured("otp", to)) {
    console.log(`[mail] (gönderilmedi, SMTP yok) ${maskRecipient(to)} → kod ${otp}`);
    return { delivered: false };
  }

  if (notDeliverable("otp", to)) {
    console.log(`[mail] (gönderilmedi, alan adı listede değil) ${maskRecipient(to)} → kod ${otp}`);
    return { delivered: false };
  }

  const info = await sendTracked("otp", {
    ...senderHeaders(),
    to,
    subject,
    text,
    html,
  });

  console.log(`[mail] doğrulama kodu gönderildi → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Şifre sıfırlama bağlantısı. Sınanabilsin diye dışa açık. */
export function resetTemplate({ link, minutes, lang, theme }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";

  const title = lang === "zh" ? "重置你的密码" : (lang === "de" ? "Passwort zurücksetzen" : lang === "fr" ? "Réinitialisez votre mot de passe" : tr ? "Şifrenizi sıfırlayın" : "Reset your password");
  const lead = lang === "zh" ? "点击下面的链接设置新密码。" : (lang === "de" ? "Über den folgenden Link legen Sie ein neues Passwort fest." : lang === "fr" ? "Le lien ci-dessous vous permet de choisir un nouveau mot de passe." : tr
    ? "Aşağıdaki bağlantıdan yeni bir şifre belirleyebilirsiniz."
    : "Use the link below to choose a new password.");
  const button = lang === "zh" ? "设置新密码" : (lang === "de" ? "Neues Passwort festlegen" : lang === "fr" ? "Définir un nouveau mot de passe" : tr ? "Yeni şifre belirle" : "Set a new password");
  const expiry = lang === "zh" ? `链接 ${minutes} 分钟内有效，且只能使用一次。` : (lang === "de" ? `Der Link ist ${minutes} Minuten gültig und kann nur einmal verwendet werden.` : lang === "fr" ? `Le lien est valable ${minutes} minutes et ne peut être utilisé qu'une fois.` : tr
    ? `Bağlantı ${minutes} dakika geçerli ve yalnızca bir kez kullanılabilir.`
    : `The link is valid for ${minutes} minutes and can be used once.`);
  const ignore = lang === "zh" ? "如果不是你本人操作，无需理会，密码不会改变。" : (lang === "de" ? "Falls Sie das nicht angefordert haben, müssen Sie nichts tun. Ihr Passwort bleibt unverändert." : lang === "fr" ? "Si vous n'êtes pas à l'origine de cette demande, vous n'avez rien à faire : votre mot de passe reste inchangé." : tr
    ? "Bu isteği siz yapmadıysanız hiçbir şey yapmanıza gerek yok; şifreniz değişmez."
    : "If you didn't request this, no action is needed. Your password stays the same.");

  const text = `${title}\n\n${lead}\n\n${link}\n\n${expiry}\n${ignore}\n`;

  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      ${cta(link, `${escapeHtml(button)}`)}
      <p class="nb-subtle" style="margin:0 0 8px;font-size:12px;color:${c.subtle};word-break:break-all;">${escapeHtml(link)}</p>
      <p class="nb-muted" style="margin:16px 0 8px;font-size:13px;color:${c.muted};">${escapeHtml(expiry)}</p>
      <p class="nb-subtle" style="margin:0;font-size:13px;color:${c.subtle};">${escapeHtml(ignore)}</p>`,
  });

  return { subject: (lang === "zh" ? "你的密码重置链接" : lang === "de" ? "Ihr Link zum Zurücksetzen des Passworts" : lang === "fr" ? "Votre lien de réinitialisation du mot de passe" : tr ? "Şifre sıfırlama bağlantınız" : "Your password reset link"), text, html };
}

export async function sendResetMail({ to, link, expiresInSeconds, lang, theme }) {
  lang = await recipientMailLang(to, lang);
  const minutes = Math.max(1, Math.round(expiresInSeconds / 60));
  const { subject, text, html } = resetTemplate({ link, minutes, lang, theme });

  if (notConfigured("password_reset", to)) {
    console.log(`[mail] (gönderilmedi, SMTP yok) ${maskRecipient(to)} → sıfırlama bağlantısı ${link}`);
    return { delivered: false };
  }

  if (notDeliverable("password_reset", to)) {
    console.log(`[mail] (gönderilmedi, alan adı listede değil) ${maskRecipient(to)} → ${link}`);
    return { delivered: false };
  }

  const info = await sendTracked("password_reset", {
    ...senderHeaders(),
    to,
    subject,
    text,
    html,
  });

  console.log(`[mail] sıfırlama bağlantısı gönderildi → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/**
 * Şifre değişikliği bildirimi.
 *
 * Kullanıcının haberi olmadan şifresi değişirse bunu öğrenmesi gerekir —
 * hesap ele geçirmenin ilk işareti çoğu zaman budur. Bu yüzden bildirim
 * bilgilendirme değil GÜVENLİK uyarısı olarak yazıldı.
 */
export function passwordChangedTemplate({ lang, theme, byAdmin }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";

  const title = lang === "zh" ? "你的密码已更改" : (lang === "de" ? "Ihr Passwort wurde geändert" : lang === "fr" ? "Votre mot de passe a été modifié" : tr ? "Şifreniz değiştirildi" : "Your password was changed");
  const lead = byAdmin
    ? (lang === "zh" ? "DeployVera 团队已重置你的账户密码。新密码会另行发给你，首次登录时需要设置自己的密码。" : lang === "de" ? "Ihr Kontopasswort wurde vom DeployVera-Team zurückgesetzt. Das neue Passwort erhalten Sie separat. Bei der ersten Anmeldung werden Sie gebeten, ein eigenes festzulegen." : lang === "fr" ? "L'équipe DeployVera a réinitialisé le mot de passe de votre compte. Le nouveau vous sera communiqué séparément, et vous choisirez le vôtre à la première connexion." : tr
      ? "Hesabınızın şifresi DeployVera ekibi tarafından sıfırlandı. Yeni şifreniz size ayrıca iletilecek; ilk girişte kendi şifrenizi belirlemeniz istenecek."
      : "Your account password was reset by the DeployVera team. Your new password will be shared separately, and you'll be asked to set your own at first sign-in.")
    : (lang === "zh" ? "你的账户密码刚刚已更改，所有设备都已退出登录。" : lang === "de" ? "Das Passwort Ihres Kontos wurde soeben geändert. Sie wurden auf allen Geräten abgemeldet." : lang === "fr" ? "Le mot de passe de votre compte vient d'être modifié et toutes vos sessions ont été fermées." : tr
      ? "Hesabınızın şifresi az önce değiştirildi. Tüm cihazlardaki oturumlarınız kapatıldı."
      : "Your account password was just changed. All your sessions were signed out.");

  const warn = lang === "zh" ? "如果不是你本人操作，请立即联系我们。" : (lang === "de" ? "Falls Sie das nicht waren, melden Sie sich sofort bei uns." : lang === "fr" ? "Si ce n'était pas vous, contactez-nous immédiatement." : tr
    ? "Bu işlemi siz yapmadıysanız hemen bizimle iletişime geçin."
    : "If this wasn't you, contact us immediately.");

  const text = `${title}\n\n${lead}\n\n${warn}\n`;

  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      <p class="nb-text" style="margin:0;padding:14px 16px;border-radius:8px;background:${c.codeBg};border:1px solid ${c.border};font-size:14px;line-height:1.6;color:${c.text};">${escapeHtml(warn)}</p>`,
  });

  return { subject: title, text, html };
}

export async function sendPasswordChangedMail({ to, lang, theme, byAdmin = false }) {
  lang = await recipientMailLang(to, lang);
  const { subject, text, html } = passwordChangedTemplate({ lang, theme, byAdmin });

  if (undelivered("password_changed", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → şifre değişikliği bildirimi`);
    return { delivered: false };
  }

  const info = await sendTracked("password_changed", {
    ...senderHeaders(),
    to,
    subject,
    text,
    html,
  });

  console.log(`[mail] şifre değişikliği bildirimi → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true };
}

/**
 * Yeni ajan erişimi (kişisel erişim anahtarı ya da OAuth bağlantısı) bildirimi: kullanıcının
 * haberi olmadan oluşturulan bir jetonu erken fark etmesini sağlar.
 */
export function agentAccessGrantedTemplate({ lang, theme, kind, label }) {
  lang = normalizeMailLang(lang);
  const oauth = kind === "oauth";
  const C = {
    tr: {
      title: "Hesabınıza yeni bir ajan erişimi eklendi",
      oauth: (l) => `"${l || "Bir uygulama"}" uygulamasına OAuth ile erişim izni verildi.`,
      pat: (l) => `"${l || "Yeni anahtar"}" adlı kişisel erişim anahtarı oluşturuldu.`,
      warn: "Bunu siz yapmadıysanız hesabınızdaki “Yapay zekâ ajanı erişimi” bölümünden erişimi iptal edin ve şifrenizi değiştirin.",
    },
    en: {
      title: "A new agent access was added to your account",
      oauth: (l) => `"${l || "An application"}" was granted OAuth access.`,
      pat: (l) => `A personal access key named "${l || "new key"}" was created.`,
      warn: "If this wasn't you, revoke it from the AI agent access section of your account and change your password.",
    },
    de: {
      title: "Neuer Agent-Zugriff auf Ihr Konto",
      oauth: (l) => `„${l || "Eine Anwendung"}“ wurde OAuth-Zugriff gewährt.`,
      pat: (l) => `Ein persönlicher Zugriffsschlüssel mit dem Namen „${l || "Neuer Schlüssel"}“ wurde erstellt.`,
      warn: "Falls Sie das nicht waren, widerrufen Sie den Zugriff im Bereich „KI-Agent-Zugriff“ Ihres Kontos und ändern Sie Ihr Passwort.",
    },
    fr: {
      title: "Un nouvel accès d’agent a été ajouté à votre compte",
      oauth: (l) => `« ${l || "Une application"} » a reçu un accès OAuth.`,
      pat: (l) => `Une clé d’accès personnelle nommée « ${l || "Nouvelle clé"} » a été créée.`,
      warn: "Si vous n’en êtes pas à l’origine, révoquez cet accès dans la rubrique « Accès des agents IA » de votre compte et changez de mot de passe.",
    },
    zh: {
      title: "你的账户新增了一项代理访问权限",
      oauth: (l) => `已授予“${l || "某个应用"}”OAuth 访问权限。`,
      pat: (l) => `已创建名为“${l || "新密钥"}”的个人访问密钥。`,
      warn: "如果不是你本人操作，请到账户的“AI 代理访问”页面撤销授权，并修改密码。",
    },
  }[lang];
  const title = C.title;
  const what = oauth ? C.oauth(label) : C.pat(label);
  const warn = C.warn;
  const text = `${title}\n\n${what}\n\n${warn}\n`;
  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(what)}</p>
      <p class="nb-text" style="margin:0;padding:14px 16px;border-radius:8px;background:${c.codeBg};border:1px solid ${c.border};font-size:14px;line-height:1.6;color:${c.text};">${escapeHtml(warn)}</p>`,
  });
  return { subject: title, text, html };
}

export async function sendAgentAccessGrantedMail({ to, kind = "pat", label = "", lang, theme }) {
  lang = await recipientMailLang(to, lang);
  const { subject, text, html } = agentAccessGrantedTemplate({ lang, theme, kind, label: String(label).slice(0, 80) });
  if (undelivered("agent_access", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ajan erişimi bildirimi`);
    return { delivered: false };
  }
  const info = await sendTracked("agent_access", { ...senderHeaders(), to, subject, text, html });
  console.log(`[mail] ajan erişimi bildirimi → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true };
}

/** Başarılı yeni oturum bildirimi: hesap ele geçirmeyi erken fark ettirir. */
export function loginAlertTemplate({ name, signedInAt, ip, userAgent, lang, theme, securityUrl }) {
  lang = normalizeMailLang(lang);
  const locale = lang === "de" ? "de-DE" : lang === "fr" ? "fr-FR" : lang === "zh" ? "zh-CN" : lang === "en" ? "en-US" : "tr-TR";
  const copy = lang === "zh"
    ? {
        title: "账户登录提醒",
        hello: `你好${name ? `，${name}` : ""}，`,
        lead: "你的 DeployVera 账户刚刚有一次新登录。",
        time: "登录时间",
        ip: "IP 地址",
        device: "浏览器 / 设备",
        safe: "如果是你本人，无需任何操作。",
        warn: "如果不是，请立即修改密码并退出其他会话。",
        button: "检查账户安全",
      }
    : (lang === "de" ? {
          title: "Neue Anmeldung auf Ihrem Konto",
          hello: `Guten Tag${name ? ` ${name}` : ""},`,
          lead: "Gerade hat sich jemand neu bei Ihrem DeployVera-Konto angemeldet.",
          time: "Anmeldezeit",
          ip: "IP-Adresse",
          device: "Browser / Gerät",
          safe: "Waren Sie das, müssen Sie nichts tun.",
          warn: "Falls nicht, ändern Sie sofort Ihr Passwort und beenden Sie die anderen Sitzungen.",
          button: "Kontosicherheit prüfen",
        } : lang === "fr" ? {
          title: "Nouvelle connexion à votre compte",
          hello: `Bonjour${name ? ` ${name}` : ""},`,
          lead: "Une nouvelle connexion à votre compte DeployVera vient d'avoir lieu.",
          time: "Heure de connexion",
          ip: "Adresse IP",
          device: "Navigateur / appareil",
          safe: "Si c'est bien vous, vous n'avez rien à faire.",
          warn: "Sinon, changez immédiatement de mot de passe et fermez les autres sessions.",
          button: "Vérifier la sécurité du compte",
        } : lang === "en"
      ? {
          title: "New sign-in to your account",
          hello: `Hello${name ? ` ${name}` : ""},`,
          lead: "Someone just signed in to your DeployVera account.",
          time: "Sign-in time",
          ip: "IP address",
          device: "Browser / device",
          safe: "If this was you, no action is needed.",
          warn: "If this wasn't you, change your password and end other sessions immediately.",
          button: "Review account security",
        }
      : {
          title: "Hesabınıza yeni giriş",
          hello: `Merhaba${name ? ` ${name}` : ""},`,
          lead: "DeployVera hesabınıza az önce yeni bir giriş yapıldı.",
          time: "Giriş zamanı",
          ip: "IP adresi",
          device: "Tarayıcı / cihaz",
          safe: "Bu giriş size aitse bir şey yapmanız gerekmez.",
          warn: "Size ait değilse hemen şifrenizi değiştirin ve diğer oturumları kapatın.",
          button: "Hesap güvenliğini incele",
        });
  const parsedDate = new Date(signedInAt);
  const time = Number.isNaN(parsedDate.getTime())
    ? "—"
    : parsedDate.toLocaleString(locale, { timeZone: "Europe/Istanbul", dateStyle: "medium", timeStyle: "medium" });
  const resolvedIp = ip || "—";
  const resolvedDevice = userAgent || "—";
  const text = `${copy.title}\n\n${copy.hello}\n${copy.lead}\n\n${copy.time}: ${time}\n${copy.ip}: ${resolvedIp}\n${copy.device}: ${resolvedDevice}\n\n${copy.safe}\n${copy.warn}\n${securityUrl}\n`;
  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.title)}</h1>
      <p class="nb-text" style="margin:0 0 8px;font-size:14px;color:${c.text};">${escapeHtml(copy.hello)}</p>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 20px;border-collapse:collapse;">
        ${detailRow(c, `${escapeHtml(copy.time)}`, `${escapeHtml(time)}`)}
        ${detailRow(c, `${escapeHtml(copy.ip)}`, `${escapeHtml(resolvedIp)}`, { mono: true })}
        ${detailRow(c, `${escapeHtml(copy.device)}`, `${escapeHtml(resolvedDevice)}`)}
      </table>
      <p class="nb-muted" style="margin:0 0 8px;font-size:13px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.safe)}</p>
      <p class="nb-text" style="margin:0 0 20px;font-size:13px;font-weight:600;line-height:1.6;color:${c.text};">${escapeHtml(copy.warn)}</p>
      ${cta(securityUrl, `${escapeHtml(copy.button)}`)}`,
  });
  return { subject: copy.title, text, html };
}

/** `admin: true`: genel adresten yönetim alanı açıldı (kilit/reauth); konu ayrıca işaretlenir. */
export async function sendLoginAlertMail({ to, name, signedInAt, ip, userAgent, lang, theme, admin = false }) {
  lang = await recipientMailLang(to, lang);
  const securityUrl = `${PANEL}/clientarea/settings`;
  const template = loginAlertTemplate({
    name, signedInAt, ip, userAgent, lang, theme, securityUrl,
  });
  const { text, html } = template;
  const subject = admin ? `[Yönetim / Admin] ${template.subject}` : template.subject;
  if (undelivered("login_alert", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → giriş uyarısı`);
    return { delivered: false };
  }
  const info = await sendTracked("login_alert", {
    ...senderHeaders(), to, subject, text, html,
  });
  console.log(`[mail] giriş uyarısı → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/**
 * Yönetici bildirimleri yalnız operasyon için gerekli en az bilgiyi taşır.
 * TC kimlik, telefon ve adres gibi hassas profil alanları bilerek e-postaya
 * eklenmez; gerektiğinde yetkili yönetim panelinden ve audit kaydıyla görülür.
 */
export function adminVerifiedUserTemplate({ user, customerNumber = null, registeredAt = user.created_at, verifiedAt = new Date() }) {
  const displayName = [user.name, user.surname].filter(Boolean).join(" ") || "Belirtilmedi";
  const parsedDate = new Date(registeredAt);
  const created = Number.isNaN(parsedDate.getTime())
    ? "Bilinmiyor"
    : parsedDate.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" });
  const verificationDate = new Date(verifiedAt);
  const verified = Number.isNaN(verificationDate.getTime()) ? "Bilinmiyor"
    : verificationDate.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" });

  const cc = String(user.signup_country_code || "").trim().toUpperCase();
  const countryName = String(user.signup_country || user.country || "").trim();
  const city = String(user.signup_city || user.city || "").trim();
  const locationParts = [
    cc && countryName ? `${cc} · ${countryName}` : (countryName || cc),
    city && city !== "Bilinmiyor" ? city : "",
  ].filter(Boolean);
  const locationLabel = locationParts.length > 0 ? locationParts.join(" / ") : "Bilinmiyor";

  const ip = String(user.signup_ip || "").trim();
  const isp = String(user.signup_isp || "").trim();
  const ipLabel = [ip, isp].filter(Boolean).join(" · ") || "Bilinmiyor";

  const langCode = String(user.preferred_language || "").trim().toUpperCase() || "Belirtilmedi";

  const selfReported = String(user.medium || "").trim() === "self_reported";
  const declaredLabels = { google: "Google", twitter: "X / Twitter", linkedin: "LinkedIn", youtube: "YouTube", reddit: "Reddit", friend: "Arkadaş / tavsiye", direct: "Doğrudan biliyordu", other: "Diğer" };
  const declaredNote = selfReported ? String(user.campaign || "").trim() : "";
  const declaredLabel = selfReported
    ? [declaredLabels[String(user.source || "").trim()] || String(user.source || "").trim() || "Belirtilmedi", declaredNote ? `“${declaredNote}”` : ""].filter(Boolean).join(" · ")
    : "Yanıtlamadı";
  const src = String(user.source || "direct").trim();
  const med = String(user.medium || "none").trim();
  const refHost = String(user.referrer_host || "").trim();
  const landing = String(user.landing_path || "").trim();
  const campaign = String(user.campaign || "").trim();
  // Beyan varsa source/medium beyanla değişmiş olur; izlenen köken yalnız referrer'dan okunur.
  const originMain = selfReported ? (refHost || "Doğrudan (direct)") : refHost
    ? `${refHost} (${src}${med && med !== "none" ? ` / ${med}` : ""})`
    : src === "direct" && (!med || med === "none")
      ? "Doğrudan (direct)"
      : `${src}${med && med !== "none" ? ` / ${med}` : ""}`;
  const originDetails = [
    originMain,
    !selfReported && campaign && campaign !== "none" ? `kampanya: ${campaign}` : "",
    landing ? `giriş: ${landing}` : "",
  ].filter(Boolean).join(" · ");

  const ordinal = Number.isSafeInteger(customerNumber) && customerNumber > 0
    ? `${customerNumber.toLocaleString("tr-TR")}. müşteri` : "";
  const title = "Yeni kullanıcı hesabı doğrulandı";
  const subject = ordinal ? `${title} · ${ordinal}` : title;
  const text = `${title}\n\n${ordinal ? `Sıra: ${ordinal}\n` : ""}E-posta: ${user.email}\nAd soyad: ${displayName}\nDurum: ${user.status || "ACTIVE"}\nKonum: ${locationLabel}\nIP / İSS: ${ipLabel}\nDil: ${langCode}\nNereden geldi: ${originDetails}\nBeyanı (Bizi nereden duydunuz?): ${declaredLabel}\nKayıt: ${created}\nDoğrulama: ${verified}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${title}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${ordinal ? `DeployVera'nın <strong>${escapeHtml(ordinal)}si</strong>. ` : ""}Bir kullanıcı e-postasını doğruladı, hesabı etkinleştirildi.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
        ${detailRow(c, `E-posta`, `${escapeHtml(user.email)}`)}
        ${detailRow(c, `Ad soyad`, `${escapeHtml(displayName)}`)}
        ${detailRow(c, `Konum / Ülke`, `${escapeHtml(locationLabel)}`)}
        ${detailRow(c, `IP / İSS`, `${escapeHtml(ipLabel)}`, { mono: true })}
        ${detailRow(c, `Nereden geldi`, `${escapeHtml(originDetails)}`)}
        ${detailRow(c, `Beyanı`, `${escapeHtml(declaredLabel)}`)}
        ${detailRow(c, `Dil`, `${escapeHtml(langCode)}`)}
        ${detailRow(c, `Durum`, `${escapeHtml(user.status || "ACTIVE")}`)}
        ${detailRow(c, `Kayıt zamanı`, `${escapeHtml(created)}`)}
        ${detailRow(c, `Doğrulama zamanı`, `${escapeHtml(verified)}`)}
      </table>`,
  });
  return { subject, text, html };
}

export function adminServiceOrderTemplate({ user, service, invoice, planName }) {
  const title = "Yeni hizmet siparişi";
  const paymentStatus = invoice.paid ? "Ödendi" : "Ödeme bekliyor";
  const cycle = service.billing_cycle === "YEARLY" ? "Yıllık" : "Aylık";
  const resolvedPlan = planName || service.plan_id;
  const text = `${title}\n\nMüşteri: ${user.email}\nPaket: ${resolvedPlan}\nDönem: ${cycle}\nFatura: ${invoice.number}\nTutar: ${money(invoice.total, invoice.currency)}\nÖdeme: ${paymentStatus}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${title}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">Yeni bir hizmet ve buna bağlı fatura oluşturuldu.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
        ${detailRow(c, `Müşteri`, `${escapeHtml(user.email)}`)}
        ${detailRow(c, `Paket`, `${escapeHtml(resolvedPlan)}`)}
        ${detailRow(c, `Dönem`, `${cycle}`)}
        ${detailRow(c, `Fatura`, `${escapeHtml(invoice.number)}`, { mono: true })}
        ${detailRow(c, `Tutar`, `${escapeHtml(money(invoice.total, invoice.currency))}`)}
        ${detailRow(c, `Ödeme`, `${paymentStatus}`)}
      </table>`,
  });
  return { subject: `${title}: ${resolvedPlan}`, text, html };
}

async function sendAdminNotification(template, kind = "admin_notification", meta = {}) {
  if (!ADMIN_NOTIFICATION_EMAIL) {
    console.warn("[mail] ADMIN_NOTIFICATION_EMAIL tanımlı değil; yönetici bildirimi gönderilmedi");
    return { delivered: false };
  }
  if (undelivered(kind, ADMIN_NOTIFICATION_EMAIL, meta)) {
    console.log(`[mail] (gönderilmedi) yönetici → ${template.subject}`);
    return { delivered: false };
  }
  const info = await sendTracked(kind, {
    ...senderHeaders(),
    to: ADMIN_NOTIFICATION_EMAIL,
    subject: template.subject,
    text: template.text,
    html: template.html,
  }, meta);
  if (info?.skipped) return { delivered: false };
  console.log(`[mail] yönetici bildirimi gönderildi → ${template.subject} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export const sendAdminVerifiedUserMail = (options) => {
  if (options?.user?.status !== "ACTIVE" || options.user.email_verified !== true) {
    return Promise.resolve({ delivered: false });
  }
  return sendAdminNotification(adminVerifiedUserTemplate(options), "admin_verified_user");
};

export const sendAdminServiceOrderMail = (options) =>
  sendAdminNotification(adminServiceOrderTemplate(options), "admin_service_order");

/** Telefon eşleştirme kodu e-postaya asla yazılmaz; yalnızca işlem haberi verilir. */
export function adminMobilePairingTemplate({ adminEmail, expiresAt, replacedPending }) {
  const title = "Yönetici telefonu eşleme kodu oluşturuldu";
  const expires = new Date(expiresAt);
  const expiresLabel = Number.isNaN(expires.getTime())
    ? "10 dakika"
    : expires.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" });
  const replacement = replacedPending
    ? "Önceki bekleyen eşleştirme kodu iptal edildi."
    : "Bu hesap için bekleyen başka bir eşleştirme kodu yoktu.";
  const text = `${title}\n\nHesap: ${adminEmail}\nSon kullanım: ${expiresLabel}\n${replacement}\n\nKod e-postada paylaşılmaz; yalnızca yönetim panelindeki QR ile kullanılır.\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${title}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(adminEmail)} hesabı için yeni bir telefon eşleştirme QR kodu oluşturuldu.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
        ${detailRow(c, `Son kullanım`, `${escapeHtml(expiresLabel)}`)}
      </table>
      <p class="nb-muted" style="margin:16px 0 0;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(replacement)} Kod bu e-postada yer almaz.</p>`,
  });
  return { subject: title, text, html };
}

export const sendAdminMobilePairingMail = (options) =>
  sendAdminNotification(adminMobilePairingTemplate(options), "admin_mobile_pairing");

/** Deneme başlangıcı — faturasız olduğu için ayrı, daha sade bir şablon. */
export function adminTrialStartedTemplate({ user, service, planName, trialEndsAt }) {
  const title = "Yeni deneme üyeliği";
  const resolvedPlan = planName || service.plan_id;
  const parsedEnd = trialEndsAt ? new Date(trialEndsAt) : null;
  const endsLabel = parsedEnd && !Number.isNaN(parsedEnd.getTime())
    ? parsedEnd.toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })
    : "Bilinmiyor";
  const text = `${title}\n\nMüşteri: ${user.email}\nPaket: ${resolvedPlan}\nDeneme bitiş: ${endsLabel}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${title}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">Bir kullanıcı ödeme bilgisi vermeden 14 günlük denemeyi başlattı.</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
        ${detailRow(c, `Müşteri`, `${escapeHtml(user.email)}`)}
        ${detailRow(c, `Paket`, `${escapeHtml(resolvedPlan)}`)}
        ${detailRow(c, `Deneme bitiş`, `${escapeHtml(endsLabel)}`)}
      </table>`,
  });
  return { subject: `${title}: ${resolvedPlan}`, text, html };
}

export const sendAdminTrialStartedMail = (options) =>
  sendAdminNotification(adminTrialStartedTemplate(options), "admin_trial_started");

/** Yayın e-postasında gösterilecek derleme yöntemi etiketi. */
const BUILD_METHOD_LABELS = {
  nixpacks: "Nixpacks", railpack: "Railpack", dockerfile: "Dockerfile",
  dockercompose: "Docker Compose", static: "Statik site",
};

/** Depo adresinden kullanıcı bilgisi, sorgu ve parça atılır; yalnız ana makine + yol kalır. */
function safeRepoUrl(value) {
  if (!value) return "Belirtilmedi";
  try {
    const url = new URL(String(value));
    return `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return "Belirtilmedi";
  }
}

function liveUrlFor({ custom_domain: custom, domain }) {
  const host = custom || domain;
  if (!host) return "Belirtilmedi";
  return /^https?:\/\//i.test(host) ? host : `https://${host}`;
}

function formatSpan(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "Bilinmiyor";
  const totalSeconds = Math.round(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days} gün`);
  if (hours) parts.push(`${hours} sa`);
  if (minutes) parts.push(`${minutes} dk`);
  if (!days && !hours && (seconds || !minutes)) parts.push(`${seconds} sn`);
  return parts.join(" ");
}

/**
 * Proje yayına çıktığında yöneticiye giden bildirim. Yalnız ad, plan, depo adresi,
 * dal, derleme yöntemi, adres ve süreler yer alır; ortam değişkeni, sır ve günlük eklenmez.
 */
export function adminProjectLiveTemplate({ event, user, project, buildDurationMs, signedUpAt, liveAt = new Date() }) {
  const first = event === "FIRST_LIVE";
  const clean = (value, max = 160) => String(value ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);
  const projectName = clean(project.name, 120) || "Proje";
  const title = first ? "İlk projesini yayınladı" : "Yeni proje yayında";
  const method = BUILD_METHOD_LABELS[String(project.build_pack || "").toLowerCase()] || "Belirtilmedi";
  const signup = new Date(signedUpAt);
  const live = new Date(liveAt);
  const sinceSignup = Number.isNaN(signup.getTime()) || Number.isNaN(live.getTime())
    ? "Bilinmiyor" : formatSpan(live.getTime() - signup.getTime());
  const rows = [
    ["E-posta", clean(user.email, 254)],
    ["Ad soyad", clean(user.name) || "Belirtilmedi"],
    ["Plan", clean(user.plan) || "Belirtilmedi"],
    ["Proje", projectName],
    ["Depo", safeRepoUrl(project.repo_url)],
    ["Dal", clean(project.branch, 120) || "Belirtilmedi"],
    ["Derleme yöntemi", method],
    ["Canlı adres", liveUrlFor(project)],
    ["Derleme süresi", buildDurationMs == null ? "Bilinmiyor" : formatSpan(Number(buildDurationMs))],
    ["Kayıttan yayına", sinceSignup],
  ];
  const text = `${title}\n\n${rows.map(([label, value]) => `${label}: ${value}`).join("\n")}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    severity: "success",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${first ? "Bir kullanıcı ilk projesini başarıyla yayına aldı." : "Bir kullanıcı yeni bir projeyi başarıyla yayına aldı."}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
        ${rows.map(([label, value]) => `${detailRow(c, `${escapeHtml(label)}`, `${escapeHtml(value)}`)}`).join("\n        ")}
      </table>`,
  });
  return { subject: `${title}: ${projectName}`, text, html };
}

export const sendAdminProjectLiveMail = (options) =>
  sendAdminNotification(adminProjectLiveTemplate(options), "admin_project_live");

export function formatTicketNumber(ticket) {
  const num = Number(ticket?.number || 0);
  const dt = ticket?.created_at ? new Date(ticket.created_at) : new Date();
  const valid = !Number.isNaN(dt.getTime()) ? dt : new Date();
  const yy = String(valid.getUTCFullYear()).slice(-2);
  const mm = String(valid.getUTCMonth() + 1).padStart(2, "0");
  const dept = { TECHNICAL: "10", BILLING: "20", SALES: "30" }[String(ticket?.department || "").toUpperCase()] || "50";
  const seq = String(100 + Math.max(1, num)).padStart(4, "0");
  return `#${yy}${mm}-${dept}-${seq}`;
}

/** Yeni talep ve müşteri yanıtı için yönetici operasyon bildirimi. */
export function adminTicketActivityTemplate({ ticket, customerEmail, activity, message }) {
  const number = formatTicketNumber(ticket);
  const subjectLabel = String(ticket.subject || "Destek talebi")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 160);
  const created = activity === "CREATED";
  const title = created ? "Yeni destek talebi" : "Destek talebine müşteri yanıtı";
  const adminUrl = `${ADMIN_PANEL}/tiramisu/tickets/${ticket.id}`;
  const department = {
    TECHNICAL: "Teknik",
    SALES: "Satış",
    BILLING: "Faturalama",
  }[ticket.department] || ticket.department || "Belirtilmedi";
  const priority = {
    LOW: "Düşük",
    NORMAL: "Normal",
    HIGH: "Yüksek",
  }[ticket.priority] || ticket.priority || "Normal";
  const safeMessage = String(message || "").trim().slice(0, 2000);
  const text = `${title}\n\nTalep: ${number}\nKonu: ${subjectLabel}\nMüşteri: ${customerEmail}\nDepartman: ${department}\nÖncelik: ${priority}\n\n${safeMessage}\n\n${adminUrl}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(created ? "Bir müşteri yeni destek talebi oluşturdu." : "Müşteri mevcut destek talebine yeni bir yanıt gönderdi.")}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 20px;border-collapse:collapse;">
        ${detailRow(c, `Talep`, `${escapeHtml(number)}`, { mono: true })}
        ${detailRow(c, `Konu`, `${escapeHtml(subjectLabel)}`)}
        ${detailRow(c, `Müşteri`, `${escapeHtml(customerEmail || "Bilinmiyor")}`)}
        ${detailRow(c, `Departman`, `${escapeHtml(department)}`)}
        ${detailRow(c, `Öncelik`, `${escapeHtml(priority)}`)}
      </table>
      <div class="nb-code nb-text" style="margin:0 0 20px;padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;font-size:15px;line-height:1.6;color:${c.text};white-space:pre-wrap;">${escapeHtml(safeMessage)}</div>
      ${cta(adminUrl, `Talebi yönetim panelinde aç`)}`,
  });
  return { subject: `[Destek] ${title} ${number}: ${subjectLabel}`, text, html };
}

export const sendAdminTicketActivityMail = (options) =>
  sendAdminNotification(adminTicketActivityTemplate(options), "admin_ticket_activity");

/** Otomatik yanıt teknik/insan işi diye devrettiğinde yöneticiye kısa özet (alıcı: ADMIN_NOTIFICATION_EMAIL). */
export function adminTicketEscalationTemplate({ ticket, customerEmail, summary, nextStep }) {
  const number = formatTicketNumber(ticket);
  const subjectLabel = String(ticket.subject || "Destek talebi").replace(/[\r\n]+/g, " ").trim().slice(0, 160);
  const adminUrl = `${ADMIN_PANEL}/tiramisu/tickets/${ticket.id}`;
  const problem = String(summary || "").trim().slice(0, 800) || "Özet üretilemedi; talebi panelden okuyun.";
  const step = String(nextStep || "").trim().slice(0, 400) || "Talebi inceleyip müşteriye elle yanıt verin.";
  const text = `Otomatik yanıt talebi size devretti\n\nTalep: ${number}\nKonu: ${subjectLabel}\nMüşteri: ${customerEmail}\n\nSorun:\n${problem}\n\nÖnerilen adım:\n${step}\n\nMüşteriye "teknik ekibe iletildi" yanıtı gitti; talep sizde bekliyor.\n${adminUrl}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">Teknik devir: ${escapeHtml(number)}</h1>
      <p class="nb-muted" style="margin:0 0 20px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(subjectLabel)} · ${escapeHtml(customerEmail || "Bilinmiyor")}</p>
      <div class="nb-code nb-text" style="margin:0 0 16px;padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;font-size:15px;line-height:1.6;color:${c.text};white-space:pre-wrap;"><strong>Sorun</strong>\n${escapeHtml(problem)}</div>
      <div class="nb-code nb-text" style="margin:0 0 20px;padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;font-size:15px;line-height:1.6;color:${c.text};white-space:pre-wrap;"><strong>Önerilen adım</strong>\n${escapeHtml(step)}</div>
      <p class="nb-muted" style="margin:0 0 20px;font-size:14px;line-height:1.6;color:${c.muted};">Müşteriye “teknik ekibe iletildi” yanıtı gitti; talep sizde bekliyor.</p>
      ${cta(adminUrl, "Talebi yönetim panelinde aç")}`,
  });
  return { subject: `[Destek] Teknik devir ${number}: ${subjectLabel}`, text, html };
}

export const sendAdminTicketEscalationMail = (options) =>
  sendAdminNotification(adminTicketEscalationTemplate(options), "admin_ticket_escalation");

/** Tutarı okunur biçime çevirir; e-postada Intl'e güvenmiyoruz. */
const money = (amount, currency = "TRY") => {
  const value = Number(amount).toFixed(2).replace(".", ",");
  return currency === "TRY" ? `${value} ₺` : `${value} ${currency}`;
};

// [fatura no, KDV hariç tutar, içindeki KDV, genel toplam (KDV dahil)]. Fiyatlar KDV dahildir; vergi üstüne eklenmez, toplamın içinden ayrıştırılır.
const invoiceLabels = { tr: ["Fatura no", "KDV hariç tutar", "İçindeki KDV", "Genel toplam (KDV dahil)"], en: ["Invoice no.", "Amount before VAT", "VAT included", "Total (VAT included)"], zh: ["发票编号", "不含税金额", "其中含增值税", "合计（含税）"], de: ["Rechnungsnummer", "Betrag ohne MwSt", "Enthaltene MwSt.", "Insgesamt (inkl. MwSt)"], fr: ["N° de facture", "Montant HT", "TVA incluse", "Total TTC"] };
// Binlik ayraçlı tutar (tr/de/fr: 1.098,42; en/zh: 1,098.42). Eski `money` (ayraçsız) yalnız yönetici bildirimlerinde kalır.
const LOCALE_NUM = { tr: "tr-TR", de: "de-DE", fr: "fr-FR", en: "en-US", zh: "zh-CN" };
const moneyL = (amount, currency = "TRY", lang = "tr") => {
  const text = new Intl.NumberFormat(LOCALE_NUM[lang] ?? "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(amount) || 0);
  return `${text} ${String(currency).trim() === "TRY" ? "₺" : String(currency).trim()}`;
};

const invoiceRow = (c, label, value, { strong = false, mono = true, muted = false } = {}) => `
        <tr>
          <td class="nb-${strong ? "text" : "subtle"}" style="padding:${strong ? "14px 12px 14px 0" : "10px 12px 10px 0"};border-bottom:1px solid ${c.border};${strong ? `font-size:16px;font-weight:600;color:${c.text};` : `font-size:13px;color:${c.subtle};`}">${escapeHtml(label)}</td>
          <td class="nb-text" style="padding:${strong ? "14px 0" : "10px 0"};white-space:nowrap;border-bottom:1px solid ${c.border};${mono ? `font-family:${MONO};` : ""}font-size:${strong ? "16px;font-weight:600" : "14px"};color:${muted ? c.muted : c.text};text-align:right;">${escapeHtml(value)}</td>
        </tr>`;

/**
 * Fatura satırları: fatura no -> (liste fiyatı, indirim) -> KDV hariç net tutar -> KDV -> genel toplam.
 * İndirim yoksa eski düzen (no, toplam, KDV, KDV hariç) aynen korunur. Tutarlar sunucudaki `invoiceBreakdown`dan gelir;
 * burada hesaplanmaz (KDV hesabı değişmez).
 */
const invoiceRows = (c, invoice, lang) => {
  const labels = invoiceLabels[lang] || invoiceLabels.tr;
  const b = invoiceBreakdown(invoice);
  const cur = invoice.currency;
  const rows = [invoiceRow(c, labels[0], String(invoice.number))];
  if (b.discount) {
    if (hasDiscountAmount(b.discount)) rows.push(invoiceRow(c, listPriceLabel(lang), moneyL(b.list_price, cur, lang)));
    rows.push(invoiceRow(c, discountLabel(b.discount, lang), hasDiscountAmount(b.discount) ? `−${moneyL(b.discount.amount, cur, lang)}` : "—"));
    rows.push(invoiceRow(c, labels[1], moneyL(invoice.subtotal, cur, lang)));
    rows.push(invoiceRow(c, `${labels[2]} (%${invoice.tax_rate})`, moneyL(invoice.tax_amount, cur, lang)));
    rows.push(invoiceRow(c, labels[3], moneyL(invoice.total, cur, lang), { strong: true }));
  } else {
    rows.push(invoiceRow(c, labels[3], moneyL(invoice.total, cur, lang), { strong: true }));
    rows.push(invoiceRow(c, `${labels[2]} (%${invoice.tax_rate})`, moneyL(invoice.tax_amount, cur, lang)));
    rows.push(invoiceRow(c, labels[1], moneyL(invoice.subtotal, cur, lang)));
  }
  return `
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 24px;border-collapse:collapse;">${rows.join("")}
      </table>`;
};

/** Düz metin sürümü için aynı döküm satırları. */
const invoiceTextLines = (invoice, lang) => {
  const b = invoiceBreakdown(invoice);
  const cur = invoice.currency;
  const lines = [`${invoice.number}`];
  if (b.discount) {
    if (hasDiscountAmount(b.discount)) lines.push(`${listPriceLabel(lang)}: ${moneyL(b.list_price, cur, lang)}`);
    lines.push(hasDiscountAmount(b.discount) ? `${discountLabel(b.discount, lang)}: −${moneyL(b.discount.amount, cur, lang)}` : discountLabel(b.discount, lang));
  }
  lines.push(`${(invoiceLabels[lang] || invoiceLabels.tr)[3]}: ${moneyL(invoice.total, cur, lang)}`);
  return lines.join("\n");
};

/** Yeni fatura bildirimi. */
export function invoiceTemplate({ invoice, lang, theme, panelUrl }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";
  const title = lang === "zh" ? "你的发票已生成" : (lang === "de" ? "Ihre Rechnung ist da" : lang === "fr" ? "Votre facture est prête" : tr ? "Faturanız hazır" : "Your invoice is ready");
  const lead = lang === "zh" ? "你的服务已开具发票，详情可在控制面板中查看。" : (lang === "de" ? "Für Ihren Dienst wurde eine Rechnung erstellt. Die Details finden Sie im Panel." : lang === "fr" ? "Une facture a été émise pour votre service. Vous en trouverez le détail dans votre panneau." : tr
    ? "Hizmetiniz için fatura oluşturuldu. Ayrıntıları panelinizden görüntüleyebilirsiniz."
    : "An invoice was created for your service. You can view the details in your panel.");
  const button = lang === "zh" ? "查看发票" : (lang === "de" ? "Rechnung anzeigen" : lang === "fr" ? "Voir la facture" : tr ? "Faturayı görüntüle" : "View invoice");

  const text = `${title}\n\n${lead}\n\n${invoiceTextLines(invoice, lang)}\n${panelUrl}\n`;

  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      ${invoiceRows(c, invoice, lang)}
      ${cta(panelUrl, `${escapeHtml(button)}`)}`,
  });

  return { subject: (lang === "zh" ? `你的发票：${invoice.number}` : lang === "de" ? `Ihre Rechnung: ${invoice.number}` : lang === "fr" ? `Votre facture : ${invoice.number}` : tr ? `Faturanız: ${invoice.number}` : `Your invoice: ${invoice.number}`), text, html };
}

/** Ödeme alındı bildirimi. */
export function paymentTemplate({ invoice, lang, theme, panelUrl, hasAttachment = false }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";
  const title = lang === "zh" ? "已收到你的付款" : (lang === "de" ? "Zahlung eingegangen" : lang === "fr" ? "Paiement reçu" : tr ? "Ödemeniz alındı" : "Payment received");
  const lead = lang === "zh" ? "付款已确认，服务已开通。谢谢。" : (lang === "de" ? "Ihre Zahlung ist bestätigt und Ihr Dienst ist aktiv. Vielen Dank." : lang === "fr" ? "Votre paiement est confirmé et votre service est actif. Merci." : tr
    ? "Ödemeniz onaylandı ve hizmetiniz etkinleştirildi. Teşekkür ederiz."
    : "Your payment is confirmed and your service is active. Thank you.");
  const attachmentNote = hasAttachment
    ? (lang === "zh" ? "正式的 PDF 发票见附件。" : lang === "de"
      ? "Die offizielle Rechnung finden Sie als PDF im Anhang."
      : lang === "fr"
        ? "Vous trouverez votre facture officielle en pièce jointe, au format PDF."
        : tr
          ? "Resmi faturanız PDF olarak ektedir."
          : "Your official PDF invoice is attached to this email.")
    : null;
  const button = lang === "zh" ? "前往控制面板" : (lang === "de" ? "Zum Panel" : lang === "fr" ? "Accéder au panneau" : tr ? "Panele git" : "Go to panel");

  const text = `${title}\n\n${lead}${attachmentNote ? `\n\n${attachmentNote}` : ""}\n\n${invoiceTextLines(invoice, lang)}\n${panelUrl}\n`;

  const html = layout({
    severity: "success",
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      ${attachmentNote ? `<p class="nb-muted" style="margin:0 0 20px;font-size:14px;line-height:1.5;color:${c.muted};">${escapeHtml(attachmentNote)}</p>` : ""}
      ${invoiceRows(c, invoice, lang)}
      ${cta(panelUrl, `${escapeHtml(button)}`)}`,
  });

  return { subject: (lang === "zh" ? `已收到付款：${invoice.number}` : lang === "de" ? `Zahlung eingegangen: ${invoice.number}` : lang === "fr" ? `Paiement reçu : ${invoice.number}` : tr ? `Ödemeniz alındı: ${invoice.number}` : `Payment received: ${invoice.number}`), text, html };
}

/** Vadesi geçmiş, hâlâ ödenmemiş fatura hatırlatması. */
export function overdueTemplate({ invoice, lang, theme, panelUrl }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";
  const title = lang === "zh" ? "你的发票已逾期" : (lang === "de" ? "Ihre Rechnung ist überfällig" : lang === "fr" ? "Votre facture est en retard" : tr ? "Faturanızın vadesi geçti" : "Your invoice is overdue");
  const lead = lang === "zh" ? "下面这张发票已逾期，尚未支付。请尽快付款，以免服务中断。" : (lang === "de" ? "Die folgende Rechnung ist überfällig. Bitte begleichen Sie sie bald, damit Ihr Dienst ohne Unterbrechung weiterläuft." : lang === "fr" ? "La facture ci-dessous a dépassé son échéance et n'est pas encore réglée. Réglez-la rapidement pour éviter une interruption de service." : tr
    ? "Aşağıdaki faturanın vadesi geçti. Hizmetiniz kesintiye uğramasın diye lütfen kısa sürede ödeyin."
    : "The invoice below is past due. Please pay it soon so your service isn't interrupted.");
  const button = lang === "zh" ? "立即支付" : (lang === "de" ? "Jetzt zahlen" : lang === "fr" ? "Payer maintenant" : tr ? "Şimdi öde" : "Pay now");

  const text = `${title}

${lead}

${invoiceTextLines(invoice, lang)}
${panelUrl}
`;

  const html = layout({
    severity: "warning",
    badge: badgeFor("overdue", lang),
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      ${invoiceRows(c, invoice, lang)}
      ${cta(panelUrl, `${escapeHtml(button)}`, c)}`,
  });

  return { subject: (lang === "zh" ? `已逾期：${invoice.number}` : lang === "de" ? `Überfällig: ${invoice.number}` : lang === "fr" ? `Échéance dépassée : ${invoice.number}` : tr ? `Vade geçti: ${invoice.number}` : `Overdue: ${invoice.number}`), text, html };
}

/**
 * `trial: true` (deneme süresi doldu, yenileme faturası ödenmedi): uygulamaların silinmediği, yalnızca durdurulduğu ve
 * faturayı ödeyince hizmetin yeniden açıldığı açıkça yazılır. Doğrulama: suspendExpiredTrials yalnız stopAllForService /
 * stopAllManagedDatabasesForService çağırır; hizmet kaydı silinmez (otomatik silme yalnız askıdaki HESAPLAR için, db/193).
 */
const TRIAL_SUSPENDED_LEAD = {
  tr: "Deneme süreniz doldu ve yenileme faturası ödenmediği için hizmetiniz askıya alındı; uygulamalarınız durduruldu. Uygulamalarınız, ayarlarınız ve veritabanlarınız silinmedi. Faturayı ödediğinizde hizmet yeniden açılır; ardından uygulamalarınızı panelden başlatabilirsiniz.",
  en: "Your trial has ended and the renewal invoice is unpaid, so your service was suspended and your apps were stopped. Your apps, settings and databases have not been deleted. When you pay the invoice the service reopens, and you can then start your apps from the panel.",
  de: "Ihr Testzeitraum ist abgelaufen und die Verlängerungsrechnung ist noch offen. Deshalb wurde Ihr Dienst gesperrt und Ihre Apps wurden gestoppt. Apps, Einstellungen und Datenbanken wurden nicht gelöscht. Sobald Sie die Rechnung bezahlen, wird der Dienst wieder freigeschaltet und Sie können Ihre Apps im Panel starten.",
  fr: "Votre essai est terminé et la facture de renouvellement est impayée : votre service a été suspendu et vos applications arrêtées. Vos applications, réglages et bases de données n'ont pas été supprimés. Dès que vous aurez réglé la facture, le service reprendra et vous pourrez relancer vos applications depuis le panneau.",
  zh: "你的试用期已结束，续费账单还没有支付，因此服务已暂停，应用已停止。应用、设置和数据库都没有删除。支付账单后服务会重新开启，之后即可在面板中启动应用。",
};

/** Ödeme gecikmesi yüzünden hizmet askıya alındı bildirimi. */
export function suspendedTemplate({ invoice, lang, theme, panelUrl, trial = false }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";
  const title = lang === "zh" ? "你的服务已被暂停" : (lang === "de" ? "Ihr Dienst wurde gesperrt" : lang === "fr" ? "Votre service est suspendu" : tr ? "Hizmetiniz askıya alındı" : "Your service has been suspended");
  const leadBase = lang === "zh" ? "因为有一张发票未支付，你的服务已暂停。付款完成后会自动恢复。" : (lang === "de" ? "Wegen einer offenen Rechnung wurde Ihr Dienst gesperrt. Sobald die Zahlung eingegangen ist, wird er automatisch wieder freigeschaltet." : lang === "fr" ? "Votre service est suspendu à cause d'une facture impayée. Il reprendra automatiquement dès réception du paiement." : tr
    ? "Ödenmemiş bir fatura yüzünden hizmetiniz askıya alındı. Ödemeyi tamamladığınızda hizmet otomatik olarak yeniden açılır."
    : "Your service was suspended because of an unpaid invoice. It reopens automatically as soon as the payment goes through.");
  const lead = trial ? TRIAL_SUSPENDED_LEAD[lang] : leadBase;
  const button = lang === "zh" ? "支付发票" : (lang === "de" ? "Rechnung bezahlen" : lang === "fr" ? "Payer la facture" : tr ? "Faturayı öde" : "Pay invoice");

  const text = `${title}

${lead}

${invoiceTextLines(invoice, lang)}
${panelUrl}
`;

  const html = layout({
    severity: "danger",
    badge: badgeFor("suspended", lang),
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      ${invoiceRows(c, invoice, lang)}
      ${cta(panelUrl, `${escapeHtml(button)}`, c)}`,
  });

  return {
    subject: (lang === "zh" ? `服务已暂停：${invoice.number}` : lang === "de" ? `Dienst gesperrt: ${invoice.number}` : lang === "fr" ? `Service suspendu : ${invoice.number}` : tr ? `Hizmetiniz askıya alındı: ${invoice.number}` : `Service suspended: ${invoice.number}`),
    text,
    html,
  };
}

const PANEL = (process.env.PANEL_URL || process.env.CORS_ORIGIN || "http://localhost:5173").replace(/\/+$/, "");
const ADMIN_PANEL = adminPanelOrigin(PANEL);

async function sendInvoiceLike(kind, template, { to, invoice, lang, theme, attachments, outbox = {}, trial = false }) {
  const panelUrl = `${PANEL}/clientarea/invoices/${invoice.id ?? ""}`;
  lang = await recipientMailLang(to, lang);
  const validAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  const { subject, text, html } = template({
    invoice,
    lang,
    theme,
    panelUrl,
    hasAttachment: validAttachments.length > 0,
    trial,
  });
  // Yeniden deneme için kişisel olmayan başvurular (fatura kimliği + sahibi).
  const meta = { userId: outbox.userId ?? invoice.user_id ?? null, context: { invoiceId: invoice.id }, retryOf: outbox.retryOf ?? null };

  if (undelivered(kind, to, meta)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${subject}`);
    return { delivered: false };
  }

  const info = await sendTracked(kind, {
    ...senderHeaders(),
    to,
    subject,
    text,
    html,
    ...(validAttachments.length > 0 ? { attachments: validAttachments } : {}),
  }, meta);

  if (info?.skipped) return { delivered: false };
  console.log(`[mail] ${subject} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true };
}

export const sendInvoiceMail = (options) => sendInvoiceLike("invoice_issued", invoiceTemplate, options);
export const sendPaymentMail = (options) => sendInvoiceLike("invoice_paid", paymentTemplate, options);
export const sendOverdueMail = (options) => sendInvoiceLike("invoice_overdue", overdueTemplate, options);
export const sendSuspendedMail = (options) => sendInvoiceLike("invoice_suspended", suspendedTemplate, options);

/* ------------------------------------------------------------------------------------------------
 * Sahibe para hareketi bildirimleri (db/238, billing-notices.js). Alıcı ADMIN_NOTIFICATION_EMAIL'dir (sabit adres yok).
 * Sandbox/test faturaları konuda "[TEST]" önekiyle gider.
 * ---------------------------------------------------------------------------------------------- */
const OWNER_EVENT_TITLES = {
  OWNER_CREATED: "Yeni sipariş faturası",
  OWNER_PAID: "Ödeme alındı",
  OWNER_FAILED_INITIAL: "Ödeme tamamlanmadı (sipariş)",
  OWNER_FAILED_RENEWAL: "Yenileme ödenmedi",
  PAYMENT_FAILED: "Ödeme başarısız",
};
const OWNER_EVENT_LEADS = {
  OWNER_CREATED: "Bir müşteri yeni bir sipariş verdi ve fatura kesildi.",
  OWNER_PAID: "Bir fatura ödendi.",
  OWNER_FAILED_INITIAL: "Sipariş faturası belirlenen süredir ödenmedi; ödeme terk edilmiş olabilir.",
  OWNER_FAILED_RENEWAL: "Yenileme faturasının vadesi geçti ve ödeme alınamadı.",
  PAYMENT_FAILED: "Ödeme sağlayıcısı bir ödemenin başarısız olduğunu bildirdi.",
};

/** @param {{event:string, ctx:object, panel?:string}} p  event: OWNER_CREATED | OWNER_PAID | OWNER_FAILED | PAYMENT_FAILED */
export function adminBillingEventTemplate({ event, ctx, panel = ADMIN_PANEL }) {
  const kind = event === "OWNER_FAILED" ? (ctx.billing_kind === "RENEWAL" ? "OWNER_FAILED_RENEWAL" : "OWNER_FAILED_INITIAL") : event;
  const title = OWNER_EVENT_TITLES[kind] ?? "Faturalama olayı";
  const tag = ctx.is_sandbox ? "[TEST] " : "";
  const hasInvoice = Boolean(ctx.number);
  const amount = hasInvoice || ctx.total != null ? moneyL(ctx.total ?? 0, ctx.currency ?? "TRY", "tr") : null;
  const b = hasInvoice ? invoiceBreakdown(ctx) : null;
  const kindLabel = ctx.billing_kind === "RENEWAL" ? "Yenileme" : ctx.billing_kind === "INITIAL" ? "İlk sipariş" : null;
  const customerUrl = ctx.user_id ? `${panel}/tiramisu/users/${ctx.user_id}` : `${panel}/tiramisu/users`;
  const invoicesUrl = `${panel}/tiramisu/invoices`;

  const rows = [
    ["Müşteri", ctx.email ?? "—", false],
    hasInvoice ? ["Fatura", String(ctx.number), true] : null,
    amount ? ["Tutar", amount, true] : null,
    ["Para birimi", String(ctx.currency ?? "—"), true],
    kindLabel ? ["Tür", kindLabel, false] : null,
    ctx.provider_label ? ["Sağlayıcı", ctx.provider_label, false] : null,
    b?.discount ? ["İndirim", hasDiscountAmount(b.discount) ? `${discountLabel(b.discount, "tr")} · −${moneyL(b.discount.amount, ctx.currency, "tr")}` : discountLabel(b.discount, "tr"), false] : null,
    ctx.plan_name ? ["Paket", `${ctx.plan_name}${ctx.billing_cycle ? ` · ${ctx.billing_cycle === "YEARLY" ? "yıllık" : "aylık"}` : ""}`, false] : null,
    ctx.due_at && (kind === "OWNER_FAILED_INITIAL" || kind === "OWNER_FAILED_RENEWAL")
      ? ["Vade", new Date(ctx.due_at).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" }), false] : null,
    ctx.reason ? ["Neden", String(ctx.reason).slice(0, 200), false] : null,
    ctx.user_role === "admin" ? ["Hesap", "yönetici hesabı", false] : null,
    ctx.is_sandbox ? ["Ortam", "sandbox / test", false] : null,
  ].filter(Boolean);

  const subject = `${tag}${title}${hasInvoice ? `: ${ctx.number}` : ""}${amount && Number(ctx.total) > 0 ? ` · ${amount}` : ""}${ctx.email ? ` · ${ctx.email}` : ""}`;
  const text = `${tag}${title}\n\n${OWNER_EVENT_LEADS[kind] ?? ""}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nMüşteri: ${customerUrl}\nFaturalar: ${invoicesUrl}\n`;
  const html = layout({
    admin: true,
    lang: "tr",
    severity: kind === "OWNER_PAID" ? "success" : kind.startsWith("OWNER_FAILED") || kind === "PAYMENT_FAILED" ? "warning" : "default",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(tag + title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(OWNER_EVENT_LEADS[kind] ?? "")}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 24px;border-collapse:collapse;">${rows.map(([k, v, mono]) => invoiceRow(c, k, v, { mono })).join("")}
      </table>
      ${cta(customerUrl, "Müşteriyi aç")}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;line-height:1.6;"><a href="${escapeHtml(invoicesUrl)}" style="color:${c.muted};">Faturalar listesi</a></p>`,
  });
  return { subject, text, html };
}

export const sendAdminBillingEventMail = (options) =>
  sendAdminNotification(adminBillingEventTemplate(options), "admin_billing_event", {
    userId: options?.ctx?.user_id ?? null,
    context: { invoiceId: options?.ctx?.invoice_id ?? null, event: options?.event ?? null },
  });

/* ------------------------------------------------------------------------------------------------
 * Müşteri kurtarma e-postaları (db/238, billing-recovery-copy.js). Ödemesi tamamlanmayan ilk siparişe ve ödenmeyen yenilemeye.
 * email_outbox'a `billing_recovery` türüyle yazılır ve başarısız olursa email-outbox-retry yeniden dener (fatura ödendiyse/iptalse durur).
 * ---------------------------------------------------------------------------------------------- */
export function billingRecoveryTemplate({ name, lang, notice, invoice, cardEnabled = false, panel = PANEL }) {
  const L = normalizeMailLang(lang);
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const id = /^[0-9a-f-]{36}$/i.test(String(invoice.id ?? invoice.invoice_id ?? "")) ? (invoice.id ?? invoice.invoice_id) : null;
  const href = id ? `${panel}/clientarea/invoices/${id}${cardEnabled ? "/pay" : ""}` : `${panel}/clientarea/invoices`;
  const copy = recoveryCopy({
    lang: L, notice, firstName, number: invoice.number, plan: invoice.plan_name, cpu: invoice.cpu_limit, memoryMb: invoice.memory_mb,
    diskGb: invoice.disk_gb, apps: invoice.app_quota, total: invoice.total, currency: invoice.currency, dueAt: invoice.due_at,
    periodStart: invoice.period_start, cardEnabled, paymentFailure: invoice.payment_failure === true,
  });
  const text = `${copy.greeting}\n\n${copy.lead}\n${copy.facts.length ? `${copy.facts.map((f) => `- ${f}`).join("\n")}\n` : ""}\n${copy.paras.join("\n\n")}\n\n${href}\n\n${copy.sign}\n`;
  const html = layout({
    lang: copy.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      <p class="nb-muted" style="margin:0 0 ${copy.facts.length ? 8 : 16}px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      ${copy.facts.length ? `<ul class="nb-muted" style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.6;color:${c.muted};">${copy.facts.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : ""}
      ${copy.paras.map((p) => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      ${cta(href, escapeHtml(copy.cta))}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

/** Başarısızlıkta atar (sendTracked sonucu email_outbox'a FAILED yazar ve yeniden denenir); alıcı/yapılandırma eksikse {delivered:false}. */
export async function sendBillingRecoveryMail({ userId, to, name, lang, notice, invoice, cardEnabled = false, outbox = {} }) {
  const mail = billingRecoveryTemplate({ name, lang, notice, invoice, cardEnabled });
  const meta = { userId: userId ?? outbox.userId ?? null, context: { invoiceId: invoice.id ?? invoice.invoice_id, stage: notice }, retryOf: outbox.retryOf ?? null };
  if (undelivered("billing_recovery", to, meta)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${mail.subject}`);
    return { delivered: false };
  }
  const info = await sendTracked("billing_recovery", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, meta);
  if (info?.skipped) return { delivered: false };
  console.log(`[mail] ${notice} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Yönetici bağışı sona ererken haber verir: süre bitince hizmet ücretli aboneliğe geçer, devam etmek için ödeme gerekir. */
export function complimentaryExpiryTemplate({ service, daysRemaining, lang, theme, panelUrl }) {
  lang = normalizeMailLang(lang);
  const copy = {
    zh: {
      title: "免费服务即将到期",
      lead: `${service.label} 的免费使用期还剩 ${daysRemaining} 天。到期后将按套餐原价转为付费订阅，需要付款才能继续运行。`,
      button: "查看服务",
    },
    de: {
      title: "Ihr kostenloser Dienst läuft bald ab",
      lead: `Die kostenlose Nutzung von ${service.label} endet in ${daysRemaining} ${daysRemaining === 1 ? "Tag" : "Tagen"}. Danach wird daraus ein kostenpflichtiges Abonnement zum regulären Tarifpreis. Damit der Dienst weiterläuft, müssen Sie bezahlen.`,
      button: "Dienst ansehen",
    },
    fr: {
      title: "Votre service gratuit expire bientôt",
      lead: `La période gratuite de ${service.label} se termine dans ${daysRemaining} jour${daysRemaining === 1 ? "" : "s"}. Il devient ensuite un abonnement payant au tarif normal de l'offre : il faudra le régler pour que le service continue de fonctionner.`,
      button: "Voir le service",
    },
    en: {
      title: "Your complimentary service is ending",
      lead: `The complimentary period for ${service.label} ends in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}. After that it continues as a paid subscription at the plan's normal price, and you will need to pay to keep it running.`,
      button: "View service",
    },
    tr: {
      title: "Ücretsiz hizmetinizin süresi doluyor",
      lead: `${service.label} için ücretsiz kullanım süresi ${daysRemaining} gün sonra dolacak. Ardından hizmet, planın normal fiyatıyla ücretli aboneliğe geçer; çalışmaya devam etmesi için ödeme yapmanız gerekir.`,
      button: "Hizmeti görüntüle",
    },
  }[lang];
  const text = `${copy.title}\n\n${copy.lead}\n\n${panelUrl}\n`;
  const html = layout({
    severity: "warning",
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      ${cta(panelUrl, `${escapeHtml(copy.button)}`)}`,
  });
  return { subject: copy.title, text, html };
}

/** Yönetici ücretsiz hizmeti geri aldığında: bitiş tarihi ve ardından ücretli aboneliğe geçileceği bildirilir. */
export function complimentaryRevokedTemplate({ service, endsAt, lang, theme, panelUrl }) {
  lang = normalizeMailLang(lang);
  const locale = { zh: "zh-CN", de: "de-DE", fr: "fr-FR", en: "en-GB", tr: "tr-TR" }[lang];
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "Europe/Istanbul" }).format(new Date(endsAt));
  const copy = {
    zh: {
      title: `你的免费服务将于 ${date} 结束`,
      lead: `${service.label} 的免费使用期将于 ${date} 结束。到期后将按套餐原价转为付费订阅，需要付款才能继续运行。`,
      button: "打开面板",
    },
    de: {
      title: `Ihr kostenloser Dienst endet am ${date}`,
      lead: `Die kostenlose Nutzung von ${service.label} endet am ${date}. Danach wird daraus ein kostenpflichtiges Abonnement zum regulären Tarifpreis. Damit der Dienst weiterläuft, müssen Sie bezahlen.`,
      button: "Panel öffnen",
    },
    fr: {
      title: `Votre service gratuit prend fin le ${date}`,
      lead: `La période gratuite de ${service.label} se termine le ${date}. Il devient ensuite un abonnement payant au tarif normal de l'offre : il faudra le régler pour que le service continue de fonctionner.`,
      button: "Ouvrir le panneau",
    },
    en: {
      title: `Your complimentary service ends on ${date}`,
      lead: `The complimentary period for ${service.label} ends on ${date}. After that it continues as a paid subscription at the plan's normal price, and you will need to pay to keep it running.`,
      button: "Open the panel",
    },
    tr: {
      title: `Ücretsiz hizmetiniz ${date} tarihinde sona erecek`,
      lead: `${service.label} için ücretsiz kullanım süresi ${date} tarihinde bitecek. Ardından hizmet, planın normal fiyatıyla ücretli aboneliğe geçer; çalışmaya devam etmesi için ödeme yapmanız gerekir.`,
      button: "Paneli aç",
    },
  }[lang];
  const text = `${copy.title}\n\n${copy.lead}\n\n${panelUrl}\n`;
  const html = layout({
    severity: "warning",
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      ${cta(panelUrl, `${escapeHtml(copy.button)}`)}`,
  });
  return { subject: copy.title, text, html };
}

export async function sendComplimentaryExpiryMail({ to, service, daysRemaining, lang, theme }) {
  lang = await recipientMailLang(to, lang);
  const panelUrl = `${PANEL}/clientarea/services/${service.id}`;
  const { subject, text, html } = complimentaryExpiryTemplate({
    service, daysRemaining, lang, theme, panelUrl,
  });
  if (undelivered("complimentary_expiry", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${subject}`);
    return { delivered: false };
  }
  const info = await sendTracked("complimentary_expiry", {
    ...senderHeaders(), to, subject, text, html,
  });
  console.log(`[mail] ${subject} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export async function sendComplimentaryRevokedMail({ to, service, endsAt, lang, theme }) {
  lang = await recipientMailLang(to, lang);
  const panelUrl = `${PANEL}/clientarea/services/${service.id}`;
  const { subject, text, html } = complimentaryRevokedTemplate({ service, endsAt, lang, theme, panelUrl });
  if (undelivered("complimentary_revoked", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${subject}`);
    return { delivered: false };
  }
  const info = await sendTracked("complimentary_revoked", {
    ...senderHeaders(), to, subject, text, html,
  });
  console.log(`[mail] ${subject} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Destek ekibi yanıt verdiğinde müşteriye gönderilen bildirim. */
export function ticketReplyTemplate({ ticket, reply, lang, theme, panelUrl, auto = false }) {
  lang = normalizeMailLang(lang);
  const tr = lang !== "en";
  const number = formatTicketNumber(ticket);
  const title = lang === "zh" ? "你的工单有新回复" : (lang === "de" ? "Neue Antwort auf Ihr Support-Ticket" : lang === "fr" ? "Nouvelle réponse à votre ticket" : tr ? "Destek talebinize yanıt geldi" : "Your support ticket has a new reply");
  const humanLead = lang === "zh" ? `DeployVera 回复了你的工单 ${number}“${ticket.subject}”。` : (lang === "de" ? `DeployVera hat auf Ihr Ticket ${number} „${ticket.subject}“ geantwortet.` : lang === "fr" ? `DeployVera a répondu à votre ticket ${number}, “${ticket.subject}”.` : tr
    ? `${number} numaralı “${ticket.subject}” talebiniz DeployVera ekibi tarafından yanıtlandı.`
    : `DeployVera replied to your ticket ${number}, “${ticket.subject}”.`);
  // Otomatik yanıt kendini yapay zekâ asistanı olarak belirtir; insan ekip arkadaşı gibi görünmez.
  const aiLead = {
    tr: `${number} numaralı “${ticket.subject}” talebiniz DeployVera AI Asistanı tarafından yanıtlandı. Gerekirse bir ekip arkadaşımız devralır.`,
    en: `DeployVera AI Assistant replied to your ticket ${number}, “${ticket.subject}”. A human teammate will take over if needed.`,
    de: `Der DeployVera KI-Assistent hat auf Ihr Ticket ${number}, “${ticket.subject}”, geantwortet. Bei Bedarf übernimmt ein menschlicher Kollege.`,
    fr: `L’assistant IA de DeployVera a répondu à votre ticket ${number}, “${ticket.subject}”. Un membre de l’équipe prendra le relais si nécessaire.`,
    zh: `DeployVera AI 助手已回复你的工单 ${number}“${ticket.subject}”。如有需要，会由真人同事接手。`,
  }[lang];
  const lead = auto && aiLead ? aiLead : humanLead;
  const button = lang === "zh" ? "查看回复" : (lang === "de" ? "Antwort anzeigen" : lang === "fr" ? "Voir la réponse" : tr ? "Yanıtı görüntüle" : "View reply");
  const text = `${title}\n\n${lead}\n\n${reply}\n\n${panelUrl}\n`;
  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      <div class="nb-code nb-text" style="margin:0 0 20px;padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;font-size:15px;line-height:1.6;color:${c.text};white-space:pre-wrap;">${escapeHtml(reply)}</div>
      ${cta(panelUrl, `${escapeHtml(button)}`)}`,
  });
  return { subject: (lang === "zh" ? `支持回复：${number}` : lang === "de" ? `Support-Antwort: ${number}` : lang === "fr" ? `Réponse de l’assistance : ${number}` : tr ? `Destek yanıtı: ${number}` : `Support reply: ${number}`), text, html };
}

export async function sendTicketReplyMail({ to, ticket, reply, lang, theme, auto = false }) {
  lang = await recipientMailLang(to, lang);
  const panelUrl = `${PANEL}/clientarea/support/${ticket.id}`;
  const { subject, text, html } = ticketReplyTemplate({ ticket, reply, lang, theme, panelUrl, auto });
  if (undelivered("ticket_reply", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${subject}`);
    return { delivered: false };
  }
  const info = await sendTracked("ticket_reply", {
    ...senderHeaders(MANUAL_REPLY_TO_EMAIL), to, subject, text, html,
  });
  console.log(`[mail] ${subject} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true };
}

/**
 * Yeni hesaba kurucudan giden tek seferlik kişisel not (metin: onboarding-nudge-copy.js). Markasız düz metin + düz
 * HTML; hesabın kullanımıyla ilgili bir hizmet mesajıdır, indirim ya da kampanya içermez.
 */
export function onboardingNudgeTemplate({ name, lang = "en", senderName, stage = "none", unsubscribeUrl = null }) {
  return onboardingNudgeMail({ name, lang: normalizeMailLang(lang), senderName, stage, panel: PANEL, escapeHtml, unsubscribeUrl });
}

/**
 * Not artık her yeni hesaba gittiği için abonelikten çıkma bağlantısı taşır (bülten bağlantısıyla aynı imzalı adres:
 * tıklayan adres newsletter_opt_outs'a girer ve sonraki pazarlama postalarını almaz). İmza anahtarı yoksa bağlantı
 * üretilemez; not yine gider, doğrulanamayacak bir bağlantı eklenmez.
 */
export function onboardingNudgeUnsubscribe(to, env = process.env, panel = PANEL) {
  if (!env.SESSION_SECRET) return { url: null, headers: {} };
  const url = newsletterUnsubscribeUrl(panel, to, env.SESSION_SECRET);
  return { url, headers: { "List-Unsubscribe": `<${url}>` } };
}

/**
 * Not kurucunun kendi adresinden çıkar (teklif e-postasıyla aynı hizalama kuralı: MAIL_FROM ile aynı alan adı
 * değilse DKIM/SPF bozulmasın diye MAIL_FROM kullanılır). Yanıtlar her durumda MANUAL_REPLY_TO_EMAIL'e gider.
 */
export function onboardingNudgeSender(senderName, env = process.env, defaultFrom = FROM) {
  const { from } = upgradeOfferSender(env, defaultFrom);
  return { from: { name: senderName, address: from.address }, replyTo: replyToFor("manual", env) };
}

export async function sendOnboardingNudgeMail({ userId, to, name, lang, senderName, stage = "none" }) {
  const unsubscribe = onboardingNudgeUnsubscribe(to);
  const { subject, text, html } = onboardingNudgeTemplate({ name, lang, senderName, stage, unsubscribeUrl: unsubscribe.url });
  if (await marketingMailBlocked("onboarding_nudge", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("onboarding_nudge", to, { userId })) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${subject}`);
    return { delivered: false };
  }
  const info = await sendTracked("onboarding_nudge", {
    ...onboardingNudgeSender(senderName), to, subject, text, html, headers: unsubscribe.headers,
  }, { userId });
  console.log(`[mail] ${subject} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true };
}

/** Başarısız build bildirimi. Build günlüğü sır içerebildiği için e-postaya konmaz. */
export function deploymentFailureTemplate({ deployment, panelUrl, theme, lang }) {
  lang = normalizeMailLang(lang);
  const fallbackName = { tr: "Uygulama", en: "Application", de: "Anwendung", fr: "Application", zh: "应用" }[lang];
  const name = String(deployment.name || fallbackName).replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const runtime = deployment.failureKind === "runtime" || deployment.failureKind === "health";
  const health = deployment.failureKind === "health";
  const C = {
    tr: {
      health: "Uygulama sağlık kontrolü başarısız", loop: "Uygulama yeniden başlatma döngüsünde", build: "Derleme başarısız",
      leadHealth: `${name} uygulaması sağlık kontrolünü geçemedi.`, leadLoop: `${name} uygulaması başlarken kapanıyor ve tekrar tekrar yeniden başlatılıyor.`,
      leadRuntime: "Uygulama şu anda erişilebilir olmayabilir. Başlangıç komutunu, çalışma ortamını ve konteyner loglarını panelde kontrol edin.",
      leadBuild: `${name} uygulamasının derlemesi tamamlanamadı. Hata ayrıntılarını güvenli şekilde panelde inceleyebilirsiniz.`,
      btnRuntime: "Uygulama ayrıntılarını aç", btnBuild: "Derleme ayrıntılarını aç",
    },
    en: {
      health: "Application health check failed", loop: "Application is in a restart loop", build: "Build failed",
      leadHealth: `${name} failed its health check.`, leadLoop: `${name} exits on startup and is being restarted repeatedly.`,
      leadRuntime: "The application may be unreachable right now. Check the start command, the runtime environment and the container logs in the panel.",
      leadBuild: `The build for ${name} could not be completed. You can review the error details safely in the panel.`,
      btnRuntime: "Open application details", btnBuild: "Open build details",
    },
    de: {
      health: "Gesundheitsprüfung der Anwendung fehlgeschlagen", loop: "Anwendung startet ständig neu", build: "Build fehlgeschlagen",
      leadHealth: `${name} hat die Gesundheitsprüfung nicht bestanden.`, leadLoop: `${name} beendet sich beim Start und wird wiederholt neu gestartet.`,
      leadRuntime: "Die Anwendung ist möglicherweise gerade nicht erreichbar. Prüfen Sie Startbefehl, Laufzeitumgebung und Container-Logs im Panel.",
      leadBuild: `Der Build von ${name} konnte nicht abgeschlossen werden. Die Fehlerdetails können Sie sicher im Panel einsehen.`,
      btnRuntime: "Anwendungsdetails öffnen", btnBuild: "Build-Details öffnen",
    },
    fr: {
      health: "Échec du contrôle de santé de l’application", loop: "L’application redémarre en boucle", build: "Échec du build",
      leadHealth: `${name} a échoué au contrôle de santé.`, leadLoop: `${name} s’arrête au démarrage et redémarre en boucle.`,
      leadRuntime: "L’application peut être inaccessible en ce moment. Vérifiez la commande de démarrage, l’environnement d’exécution et les journaux du conteneur dans le panneau.",
      leadBuild: `Le build de ${name} n’a pas pu aboutir. Vous pouvez consulter les détails de l’erreur en toute sécurité dans le panneau.`,
      btnRuntime: "Ouvrir les détails de l’application", btnBuild: "Ouvrir les détails du build",
    },
    zh: {
      health: "应用健康检查失败", loop: "应用陷入重启循环", build: "构建失败",
      leadHealth: `${name} 未通过健康检查。`, leadLoop: `${name} 启动时退出，并被反复重启。`,
      leadRuntime: "应用当前可能无法访问。请在控制面板中检查启动命令、运行环境和容器日志。",
      leadBuild: `${name} 的构建未能完成。你可以在控制面板中安全地查看错误详情。`,
      btnRuntime: "打开应用详情", btnBuild: "打开构建详情",
    },
  }[lang];
  const subject = `${runtime ? (health ? C.health : C.loop) : C.build}: ${name}`;
  const lead = runtime ? `${health ? C.leadHealth : C.leadLoop} ${C.leadRuntime}` : C.leadBuild;
  const text = `${subject}\n\n${lead}\n\n${panelUrl}\n`;
  const html = layout({
    severity: "danger",
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(subject)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(lead)}</p>
      ${cta(panelUrl, `${escapeHtml(runtime ? C.btnRuntime : C.btnBuild)}`)}`,
  });
  return { subject, text, html };
}

export function criticalSecurityAdvisoryTemplate({ lang } = {}) {
  lang = normalizeMailLang(lang);
  const panelUrl = `${PANEL}/clientarea`;
  const C = {
    tr: { subject: "DeployVera güvenlik bildirimi", kicker: "Hizmet bildirimi", h: "Güvenlik güncellemesi", lead: "Hesabınızla ilgili açık bir güvenlik bildirimi var. Etkilenen projeyi ve düzeltme adımını görmek için panelinize giriş yapın.", btn: "Paneli aç" },
    en: { subject: "DeployVera security notice", kicker: "Service notice", h: "Security update", lead: "You have an open security notice. Sign in to see the affected project and how to fix it.", btn: "Open dashboard" },
    de: { subject: "DeployVera-Sicherheitshinweis", kicker: "Servicehinweis", h: "Sicherheitsupdate", lead: "Für Ihr Konto liegt ein offener Sicherheitshinweis vor. Melden Sie sich im Panel an, um das betroffene Projekt und die Korrektur zu sehen.", btn: "Dashboard öffnen" },
    fr: { subject: "Avis de sécurité DeployVera", kicker: "Avis de service", h: "Mise à jour de sécurité", lead: "Un avis de sécurité concerne votre compte. Connectez-vous au panneau pour voir le projet concerné et la correction.", btn: "Ouvrir le panneau" },
    zh: { subject: "DeployVera 安全通知", kicker: "服务通知", h: "安全更新", lead: "你的账户有一条未处理的安全通知。请登录控制面板，查看受影响的项目和修复方法。", btn: "打开控制面板" },
  }[lang];
  const text = `${C.subject}\n\n${C.lead}\n\n${panelUrl}`;
  const html = layout({
    severity: "warning",
    lang,
    serviceOnly: true,
    body: (c) => `
      <p style="margin:0 0 12px;font-size:13px;color:${c.label};">${escapeHtml(C.kicker)}</p>
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(C.h)}</h1>
      <p class="nb-muted" style="margin:0 0 20px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(C.lead)}</p>
      ${cta(panelUrl, escapeHtml(C.btn))}`,
  });
  return { subject: C.subject, text, html };
}

export async function sendCriticalSecurityAdvisoryMail(to, lang) {
  if (undelivered("security_advisory", to)) return;
  lang = await recipientMailLang(to, lang);
  await sendTracked("security_advisory", { ...senderHeaders(), to, ...criticalSecurityAdvisoryTemplate({ lang }) });
}

export async function sendDeploymentFailureMail({ to, deployment, theme = "auto", lang }) {
  const panelUrl = `${PANEL}/clientarea/deployments/${deployment.id}`;
  lang = await recipientMailLang(to, lang);
  const { subject, text, html } = deploymentFailureTemplate({ deployment, panelUrl, theme, lang });
  if (undelivered("deployment_failure", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${subject}`);
    return { delivered: false };
  }
  const info = await sendTracked("deployment_failure", {
    ...senderHeaders(), to, subject, text, html,
  });
  console.log(`[mail] ${subject} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true };
}

/** Başarısız derleme nedeni: yalnız sabit tanı kodundan gelen kısa etiket, günlük metni asla. */
export const FAILURE_REASON_TR = {
  database_credentials: "Veritabanı kimlik bilgileri eksik veya geçersiz",
  dns: "Sunucu adı çözümlenemedi",
  database_unreachable: "Bağlantı reddedildi veya zaman aşımı",
  database_schema: "Veritabanı şeması hazır değil",
  port: "Uygulama portu açılamadı",
  disk: "Disk alanı yetersiz",
  permissions: "Dosya erişim izni hatası",
  missing_module: "Başlangıç dosyası veya bağımlılık bulunamadı",
  source_transfer: "Repo çekilirken bağlantı koptu",
  native_dependency: "Sistem veya platform paketi kurulamadı",
  missing_start: "Başlatma komutu bulunamadı",
  node_version: "Node sürümü uyumsuzluğu",
  memory: "Bellek yetersizliği",
  source_access: "Kaynak depoya erişilemedi",
  dependencies: "Bağımlılık kurulumu başarısız",
  publish_directory: "Yayın klasörü bulunamadı",
  configuration: "Ortam değişkeni (.env) eksik veya geçersiz",
  compile: "Derleme sırasında kod hatası",
  startup_error: "Uygulama açılırken hata verdi",
  unknown: "Neden günlükten belirlenemedi",
};

/** Tanı kodundan e-postada gösterilecek neden satırı; kod yoksa null. */
export function failureReasonLabel(reason) {
  const base = FAILURE_REASON_TR[reason?.code];
  if (!base) return null;
  return reason.code !== "unknown" && reason.confidence === "possible" ? `${base} (olası)` : base;
}

/** Operasyon ekibine gönderilen kısa build hatası uyarısı. Günlük ve sırlar e-postaya alınmaz. */
export function adminDeploymentFailureTemplate({ deployment, customerEmail }) {
  const name = String(deployment.name || "Uygulama").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const runtime = deployment.failureKind === "runtime" || deployment.failureKind === "health";
  const failureLabel = deployment.failureKind === "health" ? "Uygulama sağlık kontrolü başarısız" : "Uygulama yeniden başlatma döngüsünde";
  const firstBuild = !runtime && deployment.firstBuild === true;
  const subject = `[Dağıtım] ${runtime ? failureLabel : firstBuild ? "İlk derleme başarısız" : "Derleme başarısız"}: ${name}`;
  const cause = runtime ? null : failureReasonLabel(deployment.failureReason);
  const errorCode = String(deployment.errorCode || (runtime ? "RUNTIME_CRASH_LOOP" : "BUILD_FAILED"));
  const adminUrl = `${ADMIN_PANEL}/tiramisu/deployments/${deployment.id}`;
  const text = `${subject}\n\nHata kodu: ${errorCode}\n${cause ? `Olası neden: ${cause}\n` : ""}Uygulama: ${name}\nMüşteri: ${customerEmail}\n\nGüvenli build ayrıntıları: ${adminUrl}\n`;
  const html = layout({
    admin: true,
    severity: "danger",
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(subject)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(name)} uygulaması ${runtime ? (deployment.failureKind === "health" ? "sağlık kontrolünü geçemedi" : "başlarken kapanıyor ve tekrar tekrar yeniden başlatılıyor") : "derlenemedi"}. Hata günlüğü e-postaya eklenmemiştir.</p>
      <table role="presentation" style="width:100%;margin:0 0 20px;border-collapse:collapse;">
        ${detailRow(c, `Hata kodu`, `${escapeHtml(errorCode)}`, { mono: true })}
        ${cause ? `${detailRow(c, `Olası neden`, `${escapeHtml(cause)}`)}` : ""}
        ${detailRow(c, `Müşteri`, `${escapeHtml(customerEmail)}`)}
      </table>
      ${cta(adminUrl, `Yönetim panelinde incele`)}`,
  });
  return { subject, text, html };
}

export const sendAdminDeploymentFailureMail = (options) =>
  sendAdminNotification(adminDeploymentFailureTemplate(options), "admin_deployment_failure");

/** High-confidence repository abuse finding; never include source files, logs, or credentials. */
function describeRiskContainment(containment) {
  if (!containment) return null;
  if (containment.paidGrace) {
    if (containment.graceExpired) {
      return containment.deploymentStopped
        ? "Ücretli müşteri: 24 saatlik süre doldu, sorun sürüyor; yalnız bu dağıtım durduruldu (hesap/hizmet açık)."
        : "Ücretli müşteri: süre doldu ama dağıtım durdurulamadı; panelden hemen kontrol edin.";
    }
    if (containment.error) return `Ücretli müşteri uyarısı açılamadı (${String(containment.error).slice(0, 60)}); panelden hemen kontrol edin.`;
    const deadline = containment.deadline ? new Date(containment.deadline).toISOString().slice(0, 16).replace("T", " ") : "-";
    return `Ücretli müşteri: hesap/hizmet askıya alınmadı, yeni derleme engellendi. Sahibe ${containment.noticeSent ? "uyarı gönderildi" : "uyarı GÖNDERİLEMEDİ"}; son tarih ${deadline} UTC, sonra yalnız dağıtım durdurulur.`;
  }
  if (containment.skippedReason === "admin-owner") {
    return "Yönetici hesabı korundu; yalnız dağıtım engellendi.";
  }
  if (containment.error) {
    return `Otomatik karantina tamamlanamadı (${String(containment.error).slice(0, 80)}); panelden hemen kontrol edin.`;
  }
  if (containment.softStop) {
    return `Güvenilir hesap: yalnız tetikleyen proje durduruldu, hesap ACTIVE kaldı; sahibe panel bildirimi ${containment.noticeError ? "YAZILAMADI" : "eklendi"}. 30 gün içinde ikinci bulguda hesap askıya alınır.`;
  }
  if (containment.projectOnly) {
    return "Proje karantinaya alındı, durduruldu ve dış erişimi kapatıldı; bu seviyede hesap askıya alınmaz (admin incelemesi).";
  }
  const stoppedCount = Array.isArray(containment.stoppedDeployments) ? containment.stoppedDeployments.length : 0;
  const failedCount = Array.isArray(containment.failedStops) ? containment.failedStops.length : 0;
  const serviceCount = Array.isArray(containment.suspendedServiceIds) ? containment.suspendedServiceIds.length : 0;
  const parts = [
    containment.userSuspended ? "Hesap askıya alındı" : "Hesap askıya alınamadı",
    `${serviceCount} hizmet askıya alındı`,
    `${stoppedCount} dağıtım durdurulup dış erişimi kapatıldı`,
  ];
  if (Number(containment.sweptResources) > 0) parts.push(`${containment.sweptResources} ek kaynak (veritabanı/Compose) durduruldu`);
  if (failedCount > 0) parts.push(`${failedCount} konteyner durdurulamadı (acil kontrol gerekir)`);
  return parts.join(" · ");
}

export function adminDeploymentRiskTemplate({ deployment, finding, sha, source = "periodic", containment = null }) {
  const name = String(deployment?.name || "Uygulama").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const id = String(deployment?.id || "").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 80);
  const rule = String(finding?.code || "DEPLOYMENT_RISK").replace(/[^A-Z0-9_]/g, "").slice(0, 80);
  const reason = String(finding?.message || "Güvenlik politikası eşleşmesi").replace(/[\r\n<>]/g, " ").slice(0, 500);
  const commit = /^[a-f0-9]{7,64}$/i.test(String(sha || "")) ? String(sha) : "";
  const mode = { deploy: "Yayın isteği engellendi", runtime: "Çalışan uygulamada saptandı" }[source] || "Periyodik taramada saptandı";
  const containmentSummary = describeRiskContainment(containment);
  const subject = `[Güvenlik] ${rule}: ${name}`;
  const adminUrl = `${ADMIN_PANEL}/tiramisu/deployments/${id}`;
  const text = `${subject}\n\n${mode}.\nUygulama: ${name}\nDağıtım: ${id}\nKural: ${rule}\n${commit ? `Commit: ${commit}\n` : ""}${containmentSummary ? `Otomatik müdahale: ${containmentSummary}\n` : ""}Açıklama: ${reason}\n\n${adminUrl}\n`;
  const html = layout({ admin: true, severity: "danger", badge: "Güvenlik uyarısı", lang: "tr", body: (c) => `
    <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">Dağıtım güvenlik kuralı eşleşti</h1>
    <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(mode)}. Kaynak kodu ve günlükler bu e-postaya eklenmedi.</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;">
      ${detailRow(c, `Kural`, `${escapeHtml(rule)}`, { mono: true })}
      ${detailRow(c, `Uygulama`, `${escapeHtml(name)}`)}
      ${commit ? detailRow(c, `Commit`, escapeHtml(commit), { mono: true }) : ""}
      ${containmentSummary ? `${detailRow(c, `Otomatik müdahale`, `${escapeHtml(containmentSummary)}`)}` : ""}
    </table>
    <p class="nb-muted" style="margin:18px 0;color:${c.muted};font-size:14px;line-height:1.6;">${escapeHtml(reason)}</p>
    ${cta(adminUrl, "Yönetim panelinde incele")}` });
  return { subject, text, html };
}

export const sendAdminDeploymentRiskMail = (options) =>
  sendAdminNotification(adminDeploymentRiskTemplate(options), "admin_deployment_risk");

/** Havuz kilitleri için yöneticiye kod ve güvenli kaynak bağlamı gönderir; secret/log içermez. */
export function adminOperationalErrorTemplate({ code, customerEmail, serviceId, poolState, poolError, action }) {
  const safeCode = String(code || "UNKNOWN").replace(/[^A-Z0-9_]/g, "").slice(0, 80);
  const safeEmail = String(customerEmail || "bilinmiyor").replace(/[\r\n<>]/g, "").slice(0, 254);
  const safeId = String(serviceId || "bilinmiyor").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 80);
  const safeState = String(poolState || "bilinmiyor").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  const safeAction = String(action || "").replace(/[^a-zA-Z0-9_./: -]/g, "").slice(0, 180);
  const safeError = String(poolError || "").replace(/[\r\n<>]/g, " ").slice(0, 300);
  const subject = `[DeployVera] ${safeCode}: API hata bildirimi`;
  const adminUrl = `${ADMIN_PANEL}/tiramisu/services`;
  const text = `${subject}\n\nHata kodu: ${safeCode}\nMüşteri: ${safeEmail}\nHizmet: ${safeId}\nDurum: ${safeState}\nİşlem: ${safeAction}\n${safeError ? `Not: ${safeError}\n` : ""}\n${adminUrl}`;
  const html = layout({ admin: true, severity: "danger", lang: "tr", body: (c) => `
    <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">API hata kodu oluştu</h1>
    <table role="presentation" style="width:100%;border-collapse:collapse;">
      ${detailRow(c, `Hata kodu`, `${escapeHtml(safeCode)}`, { mono: true })}
      ${detailRow(c, `Müşteri`, `${escapeHtml(safeEmail)}`)}
      ${detailRow(c, `Hizmet`, `${escapeHtml(safeId)}`, { mono: true })}
      ${detailRow(c, `Durum / işlem`, `${escapeHtml(`${safeState} · ${safeAction}`)}`)}
    </table>
    ${safeError ? `<p class="nb-muted" style="margin:14px 0;color:${c.muted};font-size:13px;">${escapeHtml(safeError)}</p>` : ""}
    ${cta(adminUrl, `Hizmetleri yönet`)}`,
  });
  return { subject, text, html };
}

export const sendAdminOperationalErrorMail = (options) =>
  sendAdminNotification(adminOperationalErrorTemplate(options), "admin_operational_error");

/** Yönetici dağıtım detayından müşteriye gönderilen teknik destek mesajı. */
export function deploymentSupportTemplate({ deployment, subject, message, theme = "auto", lang }) {
  lang = normalizeMailLang(lang);
  const C = {
    tr: { app: "Uygulama", hello: "Merhaba,", team: "DeployVera Teknik Destek", btn: "Dağıtım ayrıntılarını aç" },
    en: { app: "Application", hello: "Hello,", team: "DeployVera Technical Support", btn: "Open deployment details" },
    de: { app: "Anwendung", hello: "Guten Tag,", team: "DeployVera Technischer Support", btn: "Deployment-Details öffnen" },
    fr: { app: "Application", hello: "Bonjour,", team: "Support technique DeployVera", btn: "Ouvrir les détails du déploiement" },
    zh: { app: "应用", hello: "你好，", team: "DeployVera 技术支持", btn: "打开部署详情" },
  }[lang];
  const safeSubject = String(subject).replace(/[\r\n]+/g, " ").trim().slice(0, 160);
  const safeMessage = String(message).trim().slice(0, 4000);
  const appName = String(deployment.name || C.app).replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const panelUrl = `${PANEL}/clientarea/deployments/${deployment.id}`;
  const text = `${safeSubject}\n\n${C.hello}\n\n${safeMessage}\n\n${C.app}: ${appName}\n${panelUrl}\n\n${C.team}`;
  const html = layout({
    theme,
    lang,
    body: (c) => `
      <p class="nb-muted" style="margin:0 0 12px;font-size:13px;color:${c.label};">${escapeHtml(C.team)}</p>
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(safeSubject)}</h1>
      <p class="nb-text" style="margin:0 0 8px;font-size:14px;color:${c.text};">${escapeHtml(C.hello)}</p>
      <div class="nb-code nb-text" style="margin:0 0 20px;padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;font-size:15px;line-height:1.6;color:${c.text};white-space:pre-wrap;">${escapeHtml(safeMessage)}</div>
      <p class="nb-muted" style="margin:0 0 20px;font-size:13px;color:${c.muted};"><strong>${escapeHtml(C.app)}:</strong> ${escapeHtml(appName)}</p>
      ${cta(panelUrl, escapeHtml(C.btn))}`,
  });

  return { subject: safeSubject, text, html };
}

export async function sendDeploymentSupportMail({ to, deployment, subject, message, theme = "auto", lang }) {
  lang = await recipientMailLang(to, lang);
  const { subject: safeSubject, text, html } = deploymentSupportTemplate({ deployment, subject, message, theme, lang });
  if (undelivered("deployment_support", to)) {
    console.log(`[mail] (gönderilmedi) ${maskRecipient(to)} → ${safeSubject}`);
    return { delivered: false };
  }
  const info = await sendTracked("deployment_support", {
    ...senderHeaders(MANUAL_REPLY_TO_EMAIL, `${FROM_NAME} ${{ tr: "Teknik Destek", en: "Technical Support", de: "Technischer Support", fr: "Support technique", zh: "技术支持" }[normalizeMailLang(lang)]}`),
    to,
    subject: safeSubject,
    text,
    html,
  });
  console.log(`[mail] teknik destek → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Hesap gerektirmeyen iletişim formu. Yanıt düğmesi doğrudan ziyaretçiye gider. */
export function publicContactTemplate({ name, email, subject, message, lang }) {
  lang = normalizeMailLang(lang);
  const safeSubject = String(subject).replace(/[\r\n]+/g, " ").trim().slice(0, 160);
  const text = `Gönderen: ${name} <${email}>\nDil: ${lang}\n\n${message}`;
  const html = layout({
    theme: "auto",
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">Yeni iletişim mesajı</h1>
      <p class="nb-muted" style="margin:0 0 6px;font-size:15px;color:${c.muted};"><strong>Gönderen:</strong> ${escapeHtml(name)} &lt;${escapeHtml(email)}&gt;</p>
      <p class="nb-muted" style="margin:0 0 20px;font-size:15px;color:${c.muted};"><strong>Dil:</strong> ${escapeHtml(lang)}</p>
      <div class="nb-code nb-text" style="padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;font-size:15px;line-height:1.6;color:${c.text};white-space:pre-wrap;">${escapeHtml(message)}</div>`,
  });
  return { subject: safeSubject, text, html };
}

export async function sendPublicContactMail({ name, email, subject, message, lang }) {
  if (!isConfigured()) throw new Error("SMTP_NOT_CONFIGURED");
  const { subject: safeSubject, text, html } = publicContactTemplate({ name, email, subject, message, lang });
  const contactTo = SUPPORT_EMAIL || ADMIN_NOTIFICATION_EMAIL;
  if (!contactTo) throw new Error("SUPPORT_EMAIL_NOT_CONFIGURED");
  const info = await sendTracked("public_contact", {
    from: { name: FROM_NAME, address: FROM },
    to: contactTo,
    replyTo: { name: String(name).slice(0, 100), address: email },
    subject: `[İletişim] ${safeSubject}`,
    text,
    html,
  });
  console.log(`[mail] iletişim formu → ${contactTo} (${info.messageId})`);
  return { delivered: true };
}

const NEWSLETTER_FOOTER = {
  tr: { why: "Bu mesajı DeployVera’dan e-posta almayı kabul ettiğiniz ya da hesabınız bulunduğu için aldınız.", unsubscribe: "Bu tür e-postaları almak istemiyorum" },
  en: { why: "You are receiving this message because you subscribed to DeployVera e-mails or have a DeployVera account.", unsubscribe: "Unsubscribe from these e-mails" },
  de: { why: "Sie erhalten diese Nachricht, weil Sie DeployVera-E-Mails abonniert haben oder ein DeployVera-Konto besitzen.", unsubscribe: "Diese E-Mails abbestellen" },
  fr: { why: "Vous recevez ce message car vous êtes abonné aux e-mails DeployVera ou titulaire d’un compte DeployVera.", unsubscribe: "Se désabonner de ces e-mails" },
  zh: { why: "你收到此邮件是因为你订阅了 DeployVera 邮件或拥有 DeployVera 账户。", unsubscribe: "取消订阅这些邮件" },
};

/** Newsletter / announcement. Plain-text paragraphs; HTML is always escaped. */
export function newsletterTemplate({ lang, subject, body, unsubscribeUrl, theme }) {
  lang = normalizeMailLang(lang);
  const footer = NEWSLETTER_FOOTER[lang] || NEWSLETTER_FOOTER.en;
  const paragraphs = String(body).split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const html = layout({
    theme,
    lang,
    body: (palette) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${palette.text};">${escapeHtml(subject)}</h1>
      ${paragraphs.map((part) => `<p class="nb-muted" style="margin:0 0 14px;font-size:16px;line-height:1.6;color:${palette.muted};white-space:pre-line;">${escapeHtml(part)}</p>`).join("")}
      <p class="nb-subtle" style="margin:28px 0 0;font-size:13px;line-height:1.6;color:${palette.subtle};">${escapeHtml(footer.why)}<br><a href="${escapeHtml(unsubscribeUrl)}" class="nb-muted" style="color:${palette.muted};text-decoration:underline;">${escapeHtml(footer.unsubscribe)}</a></p>`,
  });
  const text = `${subject}\n\n${paragraphs.join("\n\n")}\n\n--\n${footer.why}\n${footer.unsubscribe}: ${unsubscribeUrl}\n`;
  return { subject, text, html };
}

export async function sendNewsletterMail({ to, lang, subject, body, unsubscribeUrl: link, oneClickUrl }) {
  if (!isConfigured()) throw Object.assign(new Error("SMTP is not configured"), { code: "MAIL_NOT_CONFIGURED" });
  if (!isDeliverable(to)) return { delivered: false, skipped: true };
  if (await marketingMailBlocked("newsletter", to)) return { delivered: false, skipped: true, suppressed: true };
  const mail = newsletterTemplate({ lang, subject, body, unsubscribeUrl: link });
  return sendTracked("newsletter", {
    ...senderHeaders(),
    to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    // RFC 8058 one-click needs a POST-capable HTTPS endpoint (the API); without
    // one configured the header carries the confirmation page only.
    headers: oneClickUrl
      ? { "List-Unsubscribe": `<${oneClickUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
      : { "List-Unsubscribe": `<${link}>` },
  }).then((info) => ({ delivered: true, messageId: info.messageId }));
}

const CONFIRM_COPY = {
  tr: { subject: "DeployVera e-postalarına aboneliğinizi onaylayın", title: "Aboneliğinizi onaylayın", lead: "Bu adres için DeployVera duyurularına abonelik isteği aldık. Onaylarsanız duyuruları bu adrese göndereceğiz.", button: "Aboneliği onayla", expiry: "Bağlantı 7 gün geçerlidir.", ignore: "Bu isteği siz yapmadıysanız bu e-postayı yok sayın; onaylamadıkça hiçbir e-posta almazsınız." },
  en: { subject: "Confirm your DeployVera e-mail subscription", title: "Confirm your subscription", lead: "This address was used to subscribe to DeployVera announcements. If you confirm, we will send announcements to it.", button: "Confirm subscription", expiry: "The link is valid for 7 days.", ignore: "If you did not request this, ignore this e-mail; you will not receive anything unless you confirm." },
  de: { subject: "Bestätigen Sie Ihr DeployVera-E-Mail-Abonnement", title: "Abonnement bestätigen", lead: "Mit dieser Adresse wurden DeployVera-Ankündigungen abonniert. Wenn Sie bestätigen, schicken wir sie Ihnen zu.", button: "Abonnement bestätigen", expiry: "Der Link ist 7 Tage gültig.", ignore: "Wenn Sie dies nicht angefordert haben, ignorieren Sie diese E-Mail; ohne Bestätigung erhalten Sie nichts." },
  fr: { subject: "Confirmez votre abonnement aux e-mails DeployVera", title: "Confirmez votre abonnement", lead: "Cette adresse a été saisie pour recevoir les annonces DeployVera. Si vous confirmez, nous vous les enverrons.", button: "Confirmer l’abonnement", expiry: "Le lien est valable 7 jours.", ignore: "Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail ; sans confirmation, vous ne recevrez rien." },
  zh: { subject: "请确认你的 DeployVera 邮件订阅", title: "确认你的订阅", lead: "有人使用此邮箱订阅了 DeployVera 公告。确认后，我们会向此邮箱发送公告。", button: "确认订阅", expiry: "链接 7 天内有效。", ignore: "如果这不是你本人的操作，请忽略此邮件；未经确认，你不会收到任何邮件。" },
};

/** Double opt-in confirmation mail. HTML is escaped; link is shown in plain text too. */
export function newsletterConfirmTemplate({ lang, link, theme }) {
  lang = normalizeMailLang(lang);
  const copy = CONFIRM_COPY[lang] || CONFIRM_COPY.en;
  const text = `${copy.title}\n\n${copy.lead}\n\n${link}\n\n${copy.expiry}\n${copy.ignore}\n`;
  const html = layout({
    theme,
    lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.title)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      ${cta(link, escapeHtml(copy.button))}
      <p class="nb-subtle" style="margin:0 0 8px;font-size:12px;color:${c.subtle};word-break:break-all;">${escapeHtml(link)}</p>
      <p class="nb-muted" style="margin:16px 0 8px;font-size:13px;color:${c.muted};">${escapeHtml(copy.expiry)}</p>
      <p class="nb-subtle" style="margin:0;font-size:13px;color:${c.subtle};">${escapeHtml(copy.ignore)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendNewsletterConfirmMail({ to, link, lang, theme }) {
  lang = await recipientMailLang(to, lang);
  const mail = newsletterConfirmTemplate({ lang, link, theme });
  if (notConfigured("newsletter_confirm", to)) {
    console.log(`[mail] (gönderilmedi, SMTP yok) bülten onayı → ${maskRecipient(to)}`);
    return { delivered: false };
  }
  if (notDeliverable("newsletter_confirm", to)) {
    console.log(`[mail] (gönderilmedi, alan adı listede değil) bülten onayı → ${maskRecipient(to)}`);
    return { delivered: false };
  }
  const info = await sendTracked("newsletter_confirm", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html });
  console.log(`[mail] bülten onayı gönderildi → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export function freemiumUpsellTemplate({ name, lang = "en", stage = "day7_custom_domain", project = "", limit = "resource", offer = upgradeOfferForMail(), monthlyPrice = null }) {
  lang = normalizeMailLang(lang);
  const normalizedLang = UPSELL_LANGS.includes(String(lang || "").trim().toLowerCase()) ? String(lang).trim().toLowerCase() : "en";
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const orderUrl = upsellOrderUrl({ panel: PANEL, offer, lang: normalizedLang });
  const copy = upsellCopy({ lang: normalizedLang, stage, firstName, project, limit, offer, monthlyPrice });
  const parts = [copy.lead, copy.price, copy.offer, copy.help].filter(Boolean);

  const text = `${copy.greeting}\n\n${parts.join("\n\n")}\n\n${orderUrl}\n\n${copy.sign}\n${copy.footer}\n`;
  const html = layout({
    lang: normalizedLang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      ${parts.map((p) => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      ${cta(orderUrl, escapeHtml(copy.cta))}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>
      <p class="nb-subtle" style="margin:8px 0 0;font-size:12px;color:${c.subtle};">${escapeHtml(copy.footer)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendFreemiumUpsellMail({ userId, to, name, lang = "en", stage = "day7_custom_domain", project = "", limit = "resource", monthlyPrice = null }) {
  const mail = freemiumUpsellTemplate({ name, lang, stage, project, limit, monthlyPrice });
  if (await marketingMailBlocked("freemium_upsell", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("freemium_upsell", to, { userId })) return { delivered: false };
  const info = await sendTracked("freemium_upsell", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] freemium upsell (${stage}) → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/**
 * Deneme bitmeden önce değer özeti (db/219): uygulamalar, canlı adresler, başarılı dağıtım sayısı, Starter fiyatı ve
 * "hiçbir şey yapmazsan ne olur". Tek bağlantı: yenileme faturası varsa ödeme sayfası, yoksa Faturalar sayfası.
 */
export function trialEndValueTemplate({ name, lang = "en", stage = "days4", apps = [], totalApps = null, deploys = 0, endsAt = null, monthlyPrice = null, currency = "USD", invoiceId = null, panel = PANEL }) {
  lang = normalizeMailLang(lang);
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const hasInvoice = Boolean(invoiceId) && /^[0-9a-f-]{36}$/i.test(String(invoiceId));
  const href = hasInvoice ? `${panel}/clientarea/invoices/${invoiceId}/pay` : `${panel}/clientarea/invoices`;
  const copy = trialEndValueCopy({ lang, stage, firstName, apps, totalApps, deploys, endsAt, monthlyPrice, currency, hasInvoice });
  const facts = [...copy.appLines, ...(deploys > 0 ? [copy.deploys] : [])];
  const tail = [copy.price, copy.invoice, copy.consequence, copy.help].filter(Boolean);

  const text = `${copy.greeting}\n\n${copy.lead}\n${facts.map((f) => `- ${f}`).join("\n")}\n\n${tail.join("\n\n")}\n\n${href}\n\n${copy.sign}\n`;
  const html = layout({
    lang: copy.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      <p class="nb-muted" style="margin:0 0 8px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <ul class="nb-muted" style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.6;color:${c.muted};">${facts.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>
      ${tail.map((p) => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      ${cta(href, escapeHtml(copy.cta))}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendTrialEndValueMail({ userId, to, name, lang = "en", stage = "days4", apps = [], totalApps = null, deploys = 0, endsAt = null, monthlyPrice = null, currency = "USD", invoiceId = null }) {
  const mail = trialEndValueTemplate({ name, lang, stage, apps, totalApps, deploys, endsAt, monthlyPrice, currency, invoiceId });
  if (await marketingMailBlocked("trial_end_value", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("trial_end_value", to, { userId })) return { delivered: false };
  const info = await sendTracked("trial_end_value", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] trial end value (${stage}) → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Ücretli planda kaynak sınırına yaklaşan hizmet: bir üst paket ya da (en üst paketteyse) özel paket. */
export function resourceLimitTemplate({ name, lang = "en", project = "", reason = "ram", current, next = null, panel = PANEL, support = SUPPORT_EMAIL }) {
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const copy = resourceLimitCopy({ lang: normalizeMailLang(lang), firstName, project, reason, current, next });
  const href = next
    ? `${panel}/clientarea/order?${new URLSearchParams({ category: "container", plan: next.id, period: "monthly", currency: currencyForLang(copy.lang) })}`
    : `mailto:${support}?subject=${encodeURIComponent(copy.mailSubject)}`;
  const parts = [copy.lead, copy.offer, copy.help].filter(Boolean);
  const text = `${copy.greeting}\n\n${parts.join("\n\n")}\n\n${next ? href : support}\n\n${copy.sign}\n${copy.footer}\n`;
  const html = layout({
    lang: copy.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      ${parts.map((p) => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      ${cta(href, escapeHtml(copy.cta))}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>
      <p class="nb-subtle" style="margin:8px 0 0;font-size:12px;color:${c.subtle};">${escapeHtml(copy.footer)}</p>`,
  });
  return { subject: copy.subject, text, html, variant: copy.variant };
}

export async function sendResourceLimitMail({ userId, to, name, lang = "en", project = "", reason = "ram", current, next = null }) {
  const mail = resourceLimitTemplate({ name, lang, project, reason, current, next });
  if (await marketingMailBlocked("resource_limit", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("resource_limit", to, { userId })) return { delivered: false };
  const info = await sendTracked("resource_limit", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] resource limit (${mail.variant}) → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** 100. aktif kullanıcı kutlaması (db/190): ömür boyu %50 hediyesi. */
export function userMilestoneTemplate({ name, lang = "en", milestone = 100, panel = PANEL }) {
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const copy = milestoneCopy({ lang: normalizeMailLang(lang), firstName, milestone });
  const href = `${panel}/clientarea/order?category=container`;
  const parts = [copy.lead, copy.gift, copy.help];
  const text = `${copy.greeting}\n\n${parts.join("\n\n")}\n\n${href}\n\n${copy.sign}\n`;
  const html = layout({
    lang: copy.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      ${parts.map((p) => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      ${cta(href, escapeHtml(copy.cta))}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendUserMilestoneMail({ userId, to, name, lang = "en", milestone = 100 }) {
  const mail = userMilestoneTemplate({ name, lang, milestone });
  if (await marketingMailBlocked("user_milestone", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("user_milestone", to, { userId })) return { delivered: false };
  const info = await sendTracked("user_milestone", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] user milestone (${milestone}) → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export function sendAdminUserMilestoneMail({ milestone, activeUsers, email, delivered }) {
  const subject = `${milestone}. aktif kullanıcı: ${maskRecipient(email)}`;
  const text = `${milestone}. aktif doğrulanmış kullanıcıya ulaşıldı (aktif sayı: ${activeUsers}).\nHediye: ömür boyu %50 indirim, tüm paketler (users.founder_discount_percent = 50, kurucu kontenjanından düşmez).\nKullanıcıya kutlama e-postası: ${delivered ? "gönderildi" : "GÖNDERİLEMEDİ"}.\n`;
  const html = layout({ admin: true, lang: "tr", body: (c) => `<h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(subject)}</h1><p class="nb-muted" style="white-space:pre-line;color:${c.muted};">${escapeHtml(text)}</p>` });
  return sendAdminNotification({ subject, text, html }, "admin_user_milestone");
}

/** Kullanıcının ilk canlı projesi için tebrik (db/153 FIRST_LIVE, db/191 alıcı). */
export function firstLiveTemplate({ name, lang = "en", project = "", domain = null, customDomain = null, exposure = "PUBLIC", deploymentId = "", panel = PANEL }) {
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const host = String(exposure || "PUBLIC").toUpperCase() === "PUBLIC" ? (customDomain || domain) : null;
  const url = host ? liveUrlFor({ custom_domain: customDomain, domain }) : null;
  const copy = firstLiveCopy({ lang: normalizeMailLang(lang), firstName, project, hasUrl: Boolean(url) });
  const href = url || `${panel}/clientarea/deployments${deploymentId ? `/${encodeURIComponent(deploymentId)}` : ""}`;
  const text = `${copy.greeting}\n\n${copy.lead}\n\n${copy.where}${url ? `\n${url}` : ""}\n\n${copy.next}\n\n${url ? "" : `${href}\n\n`}${copy.sign}\n`;
  const html = layout({
    lang: copy.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.where)}${url ? `<br><a href="${escapeHtml(url)}" style="color:${c.text};">${escapeHtml(url)}</a>` : ""}</p>
      ${cta(href, escapeHtml(copy.cta))}
      <p class="nb-muted" style="margin:16px 0;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.next)}</p>
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendFirstLiveMail({ userId, to, name, lang = "en", project = "", domain = null, customDomain = null, exposure = "PUBLIC", deploymentId = "" }) {
  const mail = firstLiveTemplate({ name, lang, project, domain, customDomain, exposure, deploymentId });
  if (undelivered("first_live", to, { userId })) return { delivered: false };
  const info = await sendTracked("first_live", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] first live → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Askıdaki hesap: 7 gün sonra veri silme uyarısı (db/193). */
export function suspendedPurgeWarningTemplate({ name, lang = "en", purgeAfter }) {
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const copy = purgeWarningCopy({ lang: normalizeMailLang(lang), firstName, purgeAfter });
  const parts = [copy.lead, copy.body, copy.action];
  const text = `${copy.greeting}\n\n${parts.join("\n\n")}\n\n${copy.sign}\n`;
  const html = layout({
    lang: copy.lang,
    severity: "danger",
    badge: badgeFor("purge", copy.lang),
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      ${copy.date ? dateCallout(c, PURGE_DATE_LABEL[copy.lang] || PURGE_DATE_LABEL.en, copy.date) : ""}
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      ${parts.map((p) => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendSuspendedPurgeWarningMail({ userId, to, name, lang = "en", purgeAfter }) {
  const mail = suspendedPurgeWarningTemplate({ name, lang, purgeAfter });
  if (undelivered("suspended_purge_warning", to, { userId })) return { delivered: false };
  const info = await sendTracked("suspended_purge_warning", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] suspended purge warning → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export function sendAdminSuspendedPurgeMail({ purged = [], failed = [], mode }) {
  const subject = `Askıdaki hesap verisi ${mode === "enforce" ? "silindi" : "silinecekti (deneme)"}: ${purged.length} hesap${failed.length ? `, ${failed.length} hata` : ""}`;
  const line = (r) => `- ${r.userId}: ${r.services} hizmet${r.error ? `; HATA: ${r.error}` : ""}`;
  const text = `${subject}\n\n${[...purged, ...failed].map(line).join("\n")}\n\nFaturalar ve hesap kayıtları korunur; hesaplar askıda kalır.\n`;
  const html = layout({ admin: true, lang: "tr", body: (c) => `<h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(subject)}</h1><p class="nb-muted" style="white-space:pre-line;color:${c.muted};">${escapeHtml(text)}</p>` });
  return sendAdminNotification({ subject, text, html }, "admin_suspended_purge");
}

/**
 * Teklif e-postasının gönderen kimliği: kurucunun kişisel adresi. Ayrı bir alan adı SES kimliğini bozar;
 * bu yüzden adres MAIL_FROM ile AYNI alan adında değilse (DKIM/SPF hizası) MAIL_FROM'a düşülür.
 * Reply-To aynı adrestir. `UPGRADE_OFFER_FROM_EMAIL` ile değiştirilebilir.
 */
export function upgradeOfferSender(env = process.env, defaultFrom = FROM) {
  const wanted = String(env.UPGRADE_OFFER_FROM_EMAIL || "founder@deployvera.com").trim().toLowerCase();
  const domain = (addr) => String(addr || "").split("@")[1]?.toLowerCase();
  const aligned = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(wanted) && (!defaultFrom || domain(wanted) === domain(defaultFrom));
  const address = aligned ? wanted : defaultFrom;
  return { from: { name: "Alex Founder", address }, replyTo: address, aligned };
}

/**
 * Kişisel "ömür boyu indirim" e-postası (yönetici MCP `send_upgrade_offer`): markasız, düz kişisel e-posta.
 * HTML: düz paragraflar + tek düz metin bağlantısı, sistem yazı tipi; logo/başlık/düğme yok.
 * Yalnız yasal tek satır abonelikten çıkma altbilgisi küçük gri metinle eklenir.
 */
export function upgradeOfferTemplate({ name, lang = "en", project = "", recentBuilds = null, wall = "none", starter = null, offer = upgradeOfferForMail(), monthlyPrice = null, unsubscribeUrl, panel = PANEL, stage = "initial", initialSubject = "" }) {
  const normalizedLang = UPSELL_LANGS.includes(String(lang || "").trim().toLowerCase()) ? String(lang).trim().toLowerCase() : "en";
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const copy = stage === "followup"
    ? upgradeOfferFollowupCopy({ lang: normalizedLang, firstName, project, initialSubject, offer, panel })
    : upgradeOfferCopy({ lang: normalizedLang, firstName, project, recentBuilds, wall, starter, offer, monthlyPrice, panel });
  const footer = NEWSLETTER_FOOTER[normalizedLang] || NEWSLETTER_FOOTER.en;
  const text = `${upgradeOfferText(copy)}\n\n--\n${footer.unsubscribe}${unsubscribeUrl ? `: ${unsubscribeUrl}` : ""}\n`;
  const link = (url) => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
  const para = (block) => {
    const html = copy.url ? escapeHtml(block).split(escapeHtml(copy.url)).join(link(copy.url)) : escapeHtml(block);
    return `<p style="margin:0 0 14px;">${html.replace(/\n/g, "<br>")}</p>`;
  };
  const html = `<!DOCTYPE html>
<html lang="${normalizedLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(copy.subject)}</title></head>
<body style="margin:0;padding:16px;background:#ffffff;color:#222222;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;">
<div style="max-width:560px;">
${[copy.greeting, ...copy.blocks].map(para).join("\n")}
${offerSignatureHtml(escapeHtml)}
<p style="margin:24px 0 0;font-size:12px;color:#888888;">${unsubscribeUrl ? `<a href="${escapeHtml(unsubscribeUrl)}" style="color:#888888;">${escapeHtml(footer.unsubscribe)}</a>` : escapeHtml(footer.unsubscribe)}</p>
</div>
</body></html>`;
  return { subject: copy.subject, text, html };
}

/** Yanıt zinciri için Message-ID: açılı parantezli, boşluk/CR/LF/'<>' içermeyen tek değer; aksi hâlde null. */
export function threadMessageId(value) {
  const raw = String(value ?? "").trim();
  const inner = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  return /^[^\s<>\r\n]{1,250}$/.test(inner) && inner.includes("@") ? `<${inner}>` : null;
}

/**
 * Önce bastırma ve alan adı kontrolü çağırandadır; burada yalnız gönderim ve email_outbox kaydı vardır.
 * stage "followup": tür `upgrade_offer_followup`, konu "Re: <ilk konu>", In-Reply-To/References = ilk postanın Message-ID'si.
 * Dönüş: { delivered, messageId, subject } (messageId/subject ilk gönderimde upgrade_offer_sends'e yazılır).
 */
export async function sendUpgradeOfferMail({ userId, to, name, lang = "en", project = "", recentBuilds = null, wall = "none", starter = null, monthlyPrice = null, offer = upgradeOfferForMail(), stage = "initial", initialSubject = "", initialMessageId = null }) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw Object.assign(new Error("unsubscribe secret missing"), { code: "UNSUBSCRIBE_NOT_CONFIGURED" });
  const kind = stage === "followup" ? "upgrade_offer_followup" : "upgrade_offer";
  const unsubscribeUrl = newsletterUnsubscribeUrl(PANEL, to, secret);
  const mail = upgradeOfferTemplate({ name, lang, project, recentBuilds, wall, starter, offer, monthlyPrice, unsubscribeUrl, stage, initialSubject });
  if (await marketingMailBlocked(kind, to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered(kind, to, { userId })) return { delivered: false };
  const { from, replyTo } = upgradeOfferSender();
  const thread = stage === "followup" ? threadMessageId(initialMessageId) : null;
  const info = await sendTracked(kind, {
    from, replyTo,
    to, subject: mail.subject, text: mail.text, html: mail.html,
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
    ...(thread ? { inReplyTo: thread, references: thread } : {}),
  }, { userId });
  console.log(`[mail] ${kind.replace(/_/g, " ")} → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId, subject: mail.subject };
}

export function runtimeProcessSuspicionTemplate({ name, lang = "en", deploymentName, rule }) {
  lang = normalizeMailLang(lang);
  const normalizedLang = ["tr", "en", "de", "fr", "zh"].includes(String(lang || "").trim().toLowerCase())
    ? String(lang).trim().toLowerCase()
    : "en";
  const safeApp = String(deploymentName || { tr: "Uygulama", en: "Application", de: "Anwendung", fr: "Application", zh: "应用" }[normalizedLang]).slice(0, 120);
  const safeRule = String(rule || "RUNTIME_POLICY").slice(0, 80);
  const supportUrl = `${PANEL}/clientarea/support?new=1`;
  const copy = {
    tr: {
      subject: `Güvenlik uyarısı: ${safeApp} geçici olarak durduruldu`,
      lead: `${safeApp} konteynerinde kullanım politikamıza aykırı, şüpheli bir işlem (${safeRule}) tespit ettik ve yalnızca bu uygulamayı geçici olarak durdurduk. Hesabınız ve verileriniz silinmedi.`,
      hacked: "Bunu siz yapmadıysanız uygulamanız veya hesabınız ele geçirilmiş olabilir. Parolanızı ve ortam değişkenlerindeki anahtarları değiştirip destek talebi açın, birlikte inceleyelim.",
      button: "Destek talebi aç",
    },
    en: {
      subject: `Security notice: ${safeApp} was temporarily stopped`,
      lead: `We detected a suspicious process (${safeRule}) in ${safeApp} that violates our Acceptable Use Policy, so we temporarily stopped this app. Your account and files were not deleted.`,
      hacked: "If you didn't start this, your app or credentials may be compromised. Change your secrets and password, then open a support ticket and we'll review and restore the app with you.",
      button: "Open support ticket",
    },
    de: {
      subject: `Sicherheitshinweis: ${safeApp} wurde vorübergehend gestoppt`,
      lead: `In ${safeApp} haben wir einen verdächtigen Prozess (${safeRule}) festgestellt und die App vorübergehend gestoppt. Ihr Konto wurde nicht gelöscht.`,
      hacked: "Falls dies nicht von Ihnen stammt, wurden möglicherweise Zugangsdaten kompromittiert. Bitte ändern Sie Ihre Secrets und eröffnen Sie ein Support-Ticket.",
      button: "Support-Ticket öffnen",
    },
    fr: {
      subject: `Alerte sécurité : ${safeApp} a été temporairement arrêté`,
      lead: `Nous avons détecté dans ${safeApp} un processus suspect (${safeRule}) contraire à nos conditions d'utilisation. L'application est arrêtée temporairement ; votre compte n'a pas été supprimé.`,
      hacked: "Si vous n'êtes pas à l'origine de cette activité, vos accès ont peut-être été compromis. Renouvelez vos secrets et ouvrez un ticket de support.",
      button: "Ouvrir un ticket",
    },
    zh: {
      subject: `安全提醒：${safeApp} 已被临时停止`,
      lead: `我们在 ${safeApp} 容器内检测到违反使用政策的可疑进程（${safeRule}），因此已临时停止该应用。你的账户和数据未被删除。`,
      hacked: "如果这不是你的本意，你的应用或凭据可能已泄露。请立即更换密码和环境变量，并提交支持工单以便我们协助排查恢复。",
      button: "提交支持工单",
    },
  }[normalizedLang];

  const text = `${copy.subject}\n\n${copy.lead}\n\n${copy.hacked}\n\n${supportUrl}\n`;
  const html = layout({
    severity: "warning",
    lang: normalizedLang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <p class="nb-muted" style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.hacked)}</p>
      ${cta(supportUrl, escapeHtml(copy.button))}`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendRuntimeProcessSuspicionMail({ to, name, lang = "en", deploymentName, rule }) {
  const mail = runtimeProcessSuspicionTemplate({ name, lang, deploymentName, rule });
  if (undelivered("runtime_suspicion", to)) return { delivered: false };
  const info = await sendTracked("runtime_suspicion", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html });
  console.log(`[mail] runtime suspicion (${rule}) → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export function firstDeployReviewTemplate({ name, lang = "en", deploymentName = "" } = {}) {
  lang = normalizeMailLang(lang);
  const normalizedLang = ["tr", "en", "de", "fr", "zh"].includes(String(lang).toLowerCase()) ? String(lang).toLowerCase() : "en";
  const safeName = String(name || "").trim();
  const safeApp = String(deploymentName || "").trim() || "DeployVera";
  const panelUrl = `${publicAppOrigin()}/clientarea?feedback=1`;
  const copy = {
    tr: {
      subject: `${safeApp} yayında. DeployVera deneyiminiz nasıl?`,
      lead: `${safeName ? `Merhaba ${safeName}, ilk` : "İlk"} projeniz (${safeApp}) DeployVera'da canlıya alındı.`,
      body: "Kurulum, hız ve kullanım kolaylığı için puan verip kısaca yorum yazar mısınız? Yorumunuz, platformda neyi geliştireceğimizi doğrudan etkiliyor.",
      button: "Deneyiminizi paylaşın",
    },
    en: {
      subject: `${safeApp} is live. How was your DeployVera experience?`,
      lead: `${safeName ? `Hi ${safeName}, your` : "Your"} first project (${safeApp}) is now live on DeployVera.`,
      body: "Would you rate your experience and leave a short review? Your feedback directly shapes what we build next.",
      button: "Share your review",
    },
    de: {
      subject: `${safeApp} ist online. Wie lief es mit DeployVera?`,
      lead: `${safeName ? `Hallo ${safeName}, ` : ""}Ihr erstes Projekt (${safeApp}) läuft jetzt live auf DeployVera.`,
      body: "Mögen Sie kurz eine Bewertung oder ein paar Zeilen Feedback dalassen? Das hilft uns sehr.",
      button: "Feedback geben",
    },
    fr: {
      subject: `${safeApp} est en ligne. Comment ça s'est passé ?`,
      lead: `${safeName ? `Bonjour ${safeName}, votre` : "Votre"} premier projet (${safeApp}) est maintenant en ligne sur DeployVera.`,
      body: "Pourriez-vous noter votre expérience et laisser un court avis ? Vos retours nous aident directement à améliorer la plateforme.",
      button: "Laisser un avis",
    },
    zh: {
      subject: `${safeApp} 上线了，DeployVera 用着怎么样？`,
      lead: `${safeName ? `${safeName} 你好，` : ""}你的第一个项目（${safeApp}）已经在 DeployVera 上线了。`,
      body: "给这次部署体验打个分、写两句评价吧，你的反馈会直接帮助我们改进产品。",
      button: "分享评价",
    },
  }[normalizedLang];

  const text = `${copy.subject}\n\n${copy.lead}\n\n${copy.body}\n\n${panelUrl}\n`;
  const html = layout({
    severity: "info",
    lang: normalizedLang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <p class="nb-muted" style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.body)}</p>
      ${cta(panelUrl, escapeHtml(copy.button))}`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendFirstDeployReviewMail({ userId, to, name, lang = "en", deploymentName }) {
  const mail = firstDeployReviewTemplate({ name, lang, deploymentName });
  if (await marketingMailBlocked("first_deploy_review", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("first_deploy_review", to, { userId })) return { delivered: false };
  const info = await sendTracked("first_deploy_review", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] first deploy review → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export function referralInvitePromptTemplate({ name, lang = "en", referralCode = "" } = {}) {
  lang = normalizeMailLang(lang);
  const normalizedLang = ["tr", "en", "de", "fr", "zh"].includes(String(lang).toLowerCase()) ? String(lang).toLowerCase() : "en";
  const safeName = String(name || "").trim();
  const inviteUrl = `${publicAppOrigin()}/register?ref=${encodeURIComponent(referralCode)}`;
  const copy = {
    tr: {
      subject: "Bir arkadaşınızı davet edin, ikiniz de %20 indirim kazanın",
      lead: `${safeName ? `Merhaba ${safeName}, ` : ""}DeployVera'yı beğendiyseniz arkadaşlarınıza da önerin.`,
      body: `Size özel davet bağlantınızla kayıt olan her arkadaşınız %20 indirim kazanır, sizin hesabınıza da %20 davet indirimi tanımlanır. Davet bağlantınız: ${inviteUrl}`,
      button: "Davet bağlantısını aç",
    },
    en: {
      subject: "Invite a friend and both get 20% off",
      lead: `${safeName ? `Hi ${safeName}, enjoying` : "Enjoying"} DeployVera? Share your personal invite link.`,
      body: `Every friend who signs up with your link gets 20% off, and you get a 20% referral discount too. Your invite link: ${inviteUrl}`,
      button: "Open invite link",
    },
    de: {
      subject: "Freunde einladen: 20 % Rabatt für beide",
      lead: `${safeName ? `Hallo ${safeName}, gefällt` : "Gefällt"} Ihnen DeployVera?`,
      body: `Jeder Freund, der sich über Ihren Link registriert, erhält 20 % Rabatt, und Sie ebenfalls 20 %. Ihr Link: ${inviteUrl}`,
      button: "Einladungslink öffnen",
    },
    fr: {
      subject: "Parrainez un ami : 20 % de réduction pour vous deux",
      lead: `${safeName ? `Bonjour ${safeName}, vous` : "Vous"} appréciez DeployVera ?`,
      body: `Chaque ami inscrit via votre lien reçoit 20 % de réduction, et vous aussi. Votre lien : ${inviteUrl}`,
      button: "Voir mon lien",
    },
    zh: {
      subject: "邀请好友注册，双方都享 8 折优惠",
      lead: `${safeName ? `${safeName} 你好，` : ""}喜欢 DeployVera 吗？分享你的专属邀请链接吧！`,
      body: `好友通过你的链接注册即可享 8 折，你也能获得 8 折邀请优惠。专属链接：${inviteUrl}`,
      button: "查看邀请链接",
    },
  }[normalizedLang];

  const text = `${copy.subject}\n\n${copy.lead}\n\n${copy.body}\n`;
  const html = layout({
    severity: "info",
    lang: normalizedLang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <p class="nb-muted" style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.body)}</p>
      ${cta(inviteUrl, escapeHtml(copy.button))}`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendReferralInvitePromptMail({ userId, to, name, lang = "en", referralCode }) {
  const mail = referralInvitePromptTemplate({ name, lang, referralCode });
  if (await marketingMailBlocked("referral_invite_prompt", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("referral_invite_prompt", to, { userId })) return { delivered: false };
  const info = await sendTracked("referral_invite_prompt", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] referral invite prompt → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export async function sendReferralJoinedMail({ to, name, lang = "en" }) {
  const normalizedLang = ["tr", "en", "de", "fr", "zh"].includes(String(lang).toLowerCase()) ? String(lang).toLowerCase() : "en";
  const panelUrl = `${publicAppOrigin()}/clientarea`;
  const copy = {
    tr: {
      subject: "Arkadaşınız davetinizle katıldı: %20 indiriminiz hazır",
      body: `${name ? `Merhaba ${name}, davet` : "Davet"} bağlantınızla yeni bir kullanıcı DeployVera'ya kayıt oldu. Hesabınıza %20 davet indirimi tanımlandı.`,
      button: "Panele git",
    },
    en: {
      subject: "A friend joined via your invite (20% discount unlocked)",
      body: `${name ? `Hi ${name}, someone` : "Someone"} just signed up using your referral link. Your 20% referral discount is now active on your account.`,
      button: "Open Dashboard",
    },
    de: {
      subject: "Ein Freund hat sich über Ihren Link registriert (20 % Rabatt)",
      body: `${name ? `Hallo ${name}, jemand` : "Jemand"} hat sich über Ihren Einladungslink angemeldet. Ihre 20 % Rabatt sind jetzt aktiv.`,
      button: "Zum Dashboard",
    },
    fr: {
      subject: "Un ami a rejoint via votre lien (20 % de réduction)",
      body: `${name ? `Bonjour ${name}, un` : "Un"} ami vient de s'inscrire avec votre lien. Votre remise de 20 % est désormais active.`,
      button: "Ouvrir le panneau",
    },
    zh: {
      subject: "好友已通过你的邀请注册，8 折优惠已到账",
      body: `${name ? `${name} 你好，` : ""}有好友用你的邀请链接注册了，你的 8 折邀请优惠已生效。`,
      button: "进入控制面板",
    },
  }[normalizedLang];
  if (undelivered("referral_joined", to)) return { delivered: false };
  const text = `${copy.subject}\n\n${copy.body}\n\n${panelUrl}\n`;
  const html = layout({
    severity: "info",
    lang: normalizedLang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.body)}</p>
      ${cta(panelUrl, escapeHtml(copy.button))}`,
  });
  const info = await sendTracked("referral_joined", { ...senderHeaders(), to, subject: copy.subject, text, html });
  console.log(`[mail] referral joined → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

export async function sendAdminReviewSubmittedMail({ userEmail, userName, deploymentName, rating, comment }) {
  const adminTo = process.env.ADMIN_NOTIFY_EMAIL || process.env.SUPPORT_EMAIL || "admin@example.com";
  if (undelivered("admin_review_notice", adminTo)) return { delivered: false };
  const subject = `[DeployVera Yorum] ${rating}/5 ★: ${userEmail}`;
  const text = `Kullanıcı: ${userName || "-"} (${userEmail})\nProje: ${deploymentName || "-"}\nPuan: ${rating}/5\n\nYorum:\n${comment}\n`;
  const html = layout({
    admin: true,
    severity: "info",
    lang: "tr",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(subject)}</h1>
      <p class="nb-muted" style="margin:0 0 12px;font-size:14px;color:${c.muted};">Proje: <strong>${escapeHtml(deploymentName || "-")}</strong></p>
      <p class="nb-text" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.text};">${escapeHtml(comment)}</p>`,
  });
  const info = await sendTracked("admin_review_notice", { ...senderHeaders(), to: adminTo, subject, text, html });
  console.log(`[mail] admin review notice → ${maskRecipient(adminTo)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

/** Proje sahibine nötr güvenlik bildirimi (ele geçirilme şüphesi). İçerik abuse-signals/notice.js'ten gelir; sır/kanıt içermez. */
export async function sendOwnerSecurityNoticeMail({ to, content }) {
  if (!isConfigured() || !isDeliverable(to) || !content) return { delivered: false };
  const stepsText = content.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const text = `${content.greeting}\n\n${content.paragraphs.join("\n\n")}\n\n${content.stepsTitle}\n${stepsText}\n\n${content.appeal}\n\n${content.url}\n`;
  const html = layout({
    severity: "warning",
    lang: content.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(content.subject)}</h1>
      <p class="nb-text" style="margin:0 0 12px;font-size:15px;line-height:1.6;color:${c.text};">${escapeHtml(content.greeting)}</p>
      ${content.paragraphs.map((p) => `<p class="nb-muted" style="margin:0 0 12px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(p)}</p>`).join("")}
      <p class="nb-text" style="margin:16px 0 8px;font-size:15px;font-weight:600;color:${c.text};">${escapeHtml(content.stepsTitle)}</p>
      <ol class="nb-muted" style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.6;color:${c.muted};">${content.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ol>
      <p class="nb-muted" style="margin:0 0 24px;font-size:14px;line-height:1.6;color:${c.muted};">${escapeHtml(content.appeal)}</p>
      ${cta(content.url, escapeHtml(content.buttonLabel))}`,
  });
  const info = await sendTracked("owner_security_notice", { ...senderHeaders(), to, subject: content.subject, text, html });
  console.log(`[mail] owner security notice sent (${info.messageId})`);
  return { delivered: true, messageId: info.messageId };
}

// --- Haftalık "uygulaman bu hafta" özeti (weekly-digest.js; metinler weekly-digest-copy.js) ---
import { weeklyDigestCopy } from "./weekly-digest-copy.js";

export function weeklyDigestTemplate({ name, lang = "en", rows = [], free = false, monthlyPrice = null, unsubscribeUrl = null, panel = PANEL }) {
  const firstName = String(name || "").trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’-]/gu, "").slice(0, 40);
  const copy = weeklyDigestCopy({ lang: normalizeMailLang(lang), firstName, rows, free, monthlyPrice, panel });
  const projectsText = copy.projects.map((p) => `${p.name}${p.url ? `: ${p.url}` : ""}\n${p.lines.map((l) => `  - ${l}`).join("\n")}`).join("\n\n");
  const text = `${copy.greeting}\n\n${copy.intro}\n\n${projectsText}\n\n${copy.note}${copy.upsell ? `\n\n${copy.upsell.text}\n${copy.upsell.url}` : ""}\n\n${copy.sign}\n${copy.footer}${unsubscribeUrl ? `\n${copy.unsubscribe}: ${unsubscribeUrl}` : ""}\n`;
  const p = (s, c, extra = "") => `<p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};${extra}">${s}</p>`;
  const html = layout({
    lang: copy.lang,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      ${p(escapeHtml(copy.greeting), c)}
      ${p(escapeHtml(copy.intro), c)}
      ${copy.projects.map((pr) => `
      <p class="nb-text" style="margin:0 0 4px;font-size:16px;font-weight:600;color:${c.text};">${pr.url ? `<a href="${escapeHtml(pr.url)}" style="color:${c.text};text-decoration:underline;">${escapeHtml(pr.name)}</a>` : escapeHtml(pr.name)}</p>
      ${pr.lines.map((l) => `<p class="nb-muted" style="margin:0 0 4px;font-size:15px;line-height:1.5;color:${c.muted};">${escapeHtml(l)}</p>`).join("")}
      <div style="height:12px;line-height:12px;">&nbsp;</div>`).join("")}
      <p class="nb-subtle" style="margin:0 0 16px;font-size:12px;line-height:1.5;color:${c.subtle};">${escapeHtml(copy.note)}</p>
      ${copy.upsell ? p(`${escapeHtml(copy.upsell.text)} <a href="${escapeHtml(copy.upsell.url)}" style="color:${c.muted};text-decoration:underline;">${escapeHtml(copy.upsell.url.replace(/^https?:\/\//, "").split("?")[0])}</a>`, c, "font-size:14px;") : ""}
      <p class="nb-muted" style="margin:16px 0 0;font-size:14px;color:${c.muted};">${escapeHtml(copy.sign)}</p>
      <p class="nb-subtle" style="margin:8px 0 0;font-size:12px;color:${c.subtle};">${escapeHtml(copy.footer)}${unsubscribeUrl ? ` <a href="${escapeHtml(unsubscribeUrl)}" style="color:${c.subtle};text-decoration:underline;">${escapeHtml(copy.unsubscribe)}</a>` : ""}</p>`,
  });
  return { subject: copy.subject, text, html, firstVisitorIds: copy.firstVisitorIds };
}

/** Pazarlama kapısından (askı/yasak/doğrulanmamış/geçici alan adı) geçer; abonelikten çıkma bağlantısı ve List-Unsubscribe taşır. */
export async function sendWeeklyDigestMail({ userId, to, name, lang = "en", rows = [], free = false, monthlyPrice = null }) {
  const unsubscribe = onboardingNudgeUnsubscribe(to);
  const mail = weeklyDigestTemplate({ name, lang, rows, free, monthlyPrice, unsubscribeUrl: unsubscribe.url });
  if (await marketingMailBlocked("weekly_app_digest", to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered("weekly_app_digest", to, { userId })) return { delivered: false };
  const info = await sendTracked("weekly_app_digest", {
    ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html, headers: unsubscribe.headers,
  }, { userId });
  console.log(`[mail] weekly digest → ${maskRecipient(to)} (${info.messageId})`);
  return { delivered: true, messageId: info.messageId, firstVisitorIds: mail.firstVisitorIds };
}

/**
 * Hata takibi uyarısı (GlitchTip webhook'u → hizmet sahibi). Yalnız tr ve en; diğer diller en'e düşer.
 * Hata başlığı üçüncü taraf (müşterinin uygulaması) kaynaklıdır: kontrol karakterleri atılır, uzunluğu sınırlanır, HTML'e kaçışlanır.
 * Yığın izi, istek verisi ve kullanıcı bilgisi e-postaya girmez; ayrıntı panelde.
 */
export function errorTrackingAlertTemplate({ lang, title, projectName, serviceId }) {
  const l = normalizeMailLang(lang) === "tr" ? "tr" : "en";
  const clean = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  const issue = clean(title, 200) || (l === "tr" ? "Yeni hata" : "New error");
  const project = clean(projectName, 120) || (l === "tr" ? "Hizmetiniz" : "Your service");
  const href = `${PANEL}/clientarea/services/${encodeURIComponent(String(serviceId ?? ""))}`;
  const copy = l === "tr"
    ? {
        subject: `Yeni hata: ${issue.slice(0, 80)}`,
        heading: "Uygulamanızda yeni bir hata kaydedildi",
        lead: `${project} için hata takibi yeni bir hata bildirdi.`,
        label: "Hata", button: "Hatayı panelde aç",
        note: "Aynı hata için saatte en fazla bir e-posta gönderilir. Hata takibini kapatarak bildirimleri durdurabilirsiniz.",
      }
    : {
        subject: `New error: ${issue.slice(0, 80)}`,
        heading: "A new error was recorded in your application",
        lead: `Error tracking reported a new error for ${project}.`,
        label: "Error", button: "Open the error in the panel",
        note: "At most one email per hour is sent for the same error. You can stop notifications by turning error tracking off.",
      };
  const text = `${copy.heading}\n\n${copy.lead}\n\n${copy.label}: ${issue}\n\n${href}\n\n${copy.note}\n`;
  const html = layout({
    lang: l,
    severity: "danger",
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.heading)}</h1>
      <p class="nb-muted" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.lead)}</p>
      <div class="nb-code" style="margin:0 0 24px;padding:16px;background:${c.codeBg};border:1px solid ${c.border};border-radius:8px;">
        <span class="nb-subtle" style="font-size:13px;color:${c.subtle};">${escapeHtml(copy.label)}</span><br>
        <span class="nb-text" style="font-family:${MONO};font-size:14px;line-height:1.5;color:${c.text};">${escapeHtml(issue)}</span>
      </div>
      ${cta(href, escapeHtml(copy.button))}
      <p class="nb-subtle" style="margin:16px 0 0;font-size:12px;line-height:1.5;color:${c.subtle};">${escapeHtml(copy.note)}</p>`,
  });
  return { subject: copy.subject, text, html };
}

export async function sendErrorTrackingAlertMail({ userId, to, lang, title, projectName, serviceId }) {
  lang = await recipientMailLang(to, lang);
  const mail = errorTrackingAlertTemplate({ lang, title, projectName, serviceId });
  if (undelivered("error_tracking_alert", to, { userId })) return { delivered: false };
  const info = await sendTracked("error_tracking_alert", { ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html }, { userId });
  console.log(`[mail] error tracking alert → ${maskRecipient(to)} (${info?.messageId ?? "-"})`);
  return { delivered: true };
}

/** Özellik duyurusunun gönderen kimliği: sistem göndereni (DeployVera) + destek Reply-To; kişisel kurucu adresi değildir. */
export function featureAnnouncementSender() {
  return { from: { name: FROM_NAME, address: FROM }, replyTo: SUPPORT_EMAIL };
}

/**
 * Özellik duyurusu (yönetici MCP `send_error_tracking_announcement`): SABİT 5 dilli metin (feature-announcement-copy.js), başlık + paragraflar +
 * tek düğme (servisler sayfası) + bülten altbilgisi (neden aldığınız + abonelikten çıkma bağlantısı). Serbest metin kabul etmez.
 */
export function featureAnnouncementTemplate({ lang, key, unsubscribeUrl, panel = PANEL }) {
  const l = normalizeMailLang(lang);
  const copy = announcementCopy(key, l, panel);
  if (!copy) throw Object.assign(new Error("unknown announcement"), { code: "ANNOUNCEMENT_UNKNOWN" });
  const footer = NEWSLETTER_FOOTER[l] || NEWSLETTER_FOOTER.en;
  const text = `${copy.subject}\n\n${announcementText(copy)}\n\n--\n${footer.why}\n${footer.unsubscribe}: ${unsubscribeUrl}\n`;
  const html = layout({
    lang: l,
    body: (c) => `
      <h1 class="nb-text" style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:${c.text};">${escapeHtml(copy.subject)}</h1>
      <p class="nb-muted" style="margin:0 0 14px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(copy.greeting)}</p>
      ${copy.blocks.map((part) => `<p class="nb-muted" style="margin:0 0 14px;font-size:16px;line-height:1.6;color:${c.muted};">${escapeHtml(part)}</p>`).join("")}
      <div style="margin:22px 0;">${cta(copy.url, escapeHtml(copy.button))}</div>
      <p class="nb-muted" style="margin:0;font-size:16px;line-height:1.6;color:${c.muted};">${copy.closing.map(escapeHtml).join("<br>")}</p>
      <p class="nb-subtle" style="margin:28px 0 0;font-size:13px;line-height:1.6;color:${c.subtle};">${escapeHtml(footer.why)}<br><a href="${escapeHtml(unsubscribeUrl)}" class="nb-muted" style="color:${c.muted};text-decoration:underline;">${escapeHtml(footer.unsubscribe)}</a></p>`,
  });
  return { subject: copy.subject, text, html };
}

/**
 * Önce alan adı ve bastırma kontrolü çağırandadır; burada pazarlama kapısı, gönderim ve email_outbox kaydı vardır (tür `feature_announcement`).
 * Başlıklar: List-Unsubscribe (+ NEWSLETTER_API_URL varsa RFC 8058 tek tık). Dönüş: { delivered, messageId }.
 */
export async function sendFeatureAnnouncementMail({ userId, to, lang, key }) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw Object.assign(new Error("unsubscribe secret missing"), { code: "UNSUBSCRIBE_NOT_CONFIGURED" });
  const kind = "feature_announcement";
  const unsubscribeUrl = newsletterUnsubscribeUrl(PANEL, to, secret);
  const mail = featureAnnouncementTemplate({ lang: await recipientMailLang(to, lang), key, unsubscribeUrl });
  if (await marketingMailBlocked(kind, to, { userId })) return { delivered: false, suppressed: true };
  if (undelivered(kind, to, { userId })) return { delivered: false };
  const oneClickBase = (process.env.NEWSLETTER_API_URL || "").replace(/\/+$/, "");
  const oneClick = oneClickBase
    ? `${oneClickBase}/newsletter/unsubscribe?${new URLSearchParams({ e: newsletterNormalizeEmail(to), t: newsletterUnsubscribeToken(to, secret) })}`
    : null;
  const info = await sendTracked(kind, {
    ...senderHeaders(), to, subject: mail.subject, text: mail.text, html: mail.html,
    headers: oneClick ? { "List-Unsubscribe": `<${oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : { "List-Unsubscribe": `<${unsubscribeUrl}>` },
  }, { userId });
  console.log(`[mail] feature announcement → ${maskRecipient(to)} (${info?.messageId ?? "-"})`);
  return { delivered: true, messageId: info?.messageId ?? null };
}

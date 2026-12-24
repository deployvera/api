import crypto from "crypto";
import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { findPlan, priceForBillingCycle } from "./services.js";
import { sendInvoiceMail, sendPaymentMail, sendOverdueMail, sendSuspendedMail } from "./mailer.js";
import { getBillingProfile } from "./profile.js";
import { decrypt, encrypt, isValidTurkishNationalId, normalizeNationalId, normalizePhone } from "../config/crypto.js";
import * as iyzico from "./iyzico.js";
import { isTurkeyCountry, normalizeIdentityDocument } from "./billing-region.js";
import { invoiceBreakdown } from "./invoice-breakdown.js";
import { notifyInvoiceEvent } from "./billing-notices.js";

/**
 * Faturalar ve ödemeler.
 *
 * Tutar hesabı ve durum geçişleri veritabanındaki fonksiyonlarda: ödeme
 * alınıp faturanın açık kalması ya da fatura kapanıp hizmetin açılmaması
 * gibi yarım durumlar tek işlemde önleniyor (bkz. db/011_invoices.sql).
 */

/** KDV oranı. Değişirse eski faturalar etkilenmez, kendi oranlarını taşırlar. */
export const TAX_RATE = Number(process.env.INVOICE_TAX_RATE || 20);

/** SQL signature compatibility; deadlines are fixed in migration 086. */
const DUE_DAYS = 2;

/**
 * Sipariş anında/yenilemede faturayı beklemeden otomatik ödenmiş sayar.
 *
 * Güvenli varsayılan KAPALI: yalnızca ELLE "true" yazılırsa devrede — artık
 * gerçek bir sağlayıcı (Iyzico) bağlı, "sağlayıcı yokken otomatik onay"
 * ihtiyacı kalmadı. Geliştirmede anahtarları olmadan test etmek isteyen
 * kendi ortamında açabilir; üretimde KESİNLİKLE kapalı kalmalı.
 */
const AUTO_APPROVE =
  process.env.NODE_ENV !== "production" &&
  process.env.AUTO_APPROVE_PAYMENTS === "true";

const cyclePeriod = (cycle, from = new Date()) => {
  const end = new Date(from);
  if (cycle === "YEARLY") end.setFullYear(end.getFullYear() + 1);
  else end.setMonth(end.getMonth() + 1);
  return { start: from, end };
};

/**
 * Bir hizmet için fatura keser; otomatik onay açıksa hemen öder.
 *
 * Fatura önce kesiliyor, ödeme sonra: sıra tersi olsaydı ödemesi alınmış
 * ama faturası olmayan bir kayıt oluşabilirdi.
 *
 * `periodStart` ilk siparişte NOW'dur (varsayılan); yenilemede cron
 * hizmetin o anki `period_ends_at`'ini geçer — yeni dönem, eskisinin
 * bittiği yerden başlamalı, faturanın kesildiği andan değil.
 */
export async function invoiceForService(
  service,
  { planName, autoPay, periodStart = new Date(), renewal = false, dueDays } = {},
) {
  // `undefined` geçilirse genel ayar geçerli; ücretsiz hizmetler açıkça
  // true geçip ödeme sağlayıcısını beklemiyor.
  const shouldPay = autoPay ?? AUTO_APPROVE;
  const period = cyclePeriod(service.billing_cycle, periodStart);
  const cycleLabel = service.billing_cycle === "YEARLY" ? "yıllık" : "aylık";
  const label = renewal ? "yenileme" : "hizmet bedeli";
  const discountLabel = Number(service.discount_percent) > 0
    ? ` — %${Number(service.discount_percent)} kurucu indirimi`
    : "";
  const description = `${planName ?? service.plan_id} — ${cycleLabel} ${label}${discountLabel}`;

  const [invoice] = await sql`
    SELECT * FROM invoice_create_for_service(
      ${service.id}, ${description}, ${service.unit_price},
      ${TAX_RATE}, ${dueDays ?? DUE_DAYS}, ${period.start}, ${period.end}
    )
  `;

  // Kurucu indirimli sipariş: hizmetin `unit_price`ı indirim SONRASIDIR (services.js createService), faturada liste fiyatı/indirim
  // saklanmazdı. Döküm için indirim tutarı unit_price / (1 - yüzde) - unit_price olarak türetilir (kuruş yuvarlaması ±0,01 olabilir);
  // KDV ve toplam DEĞİŞMEZ.
  const founderPercent = Number(service.discount_percent);
  if (founderPercent > 0 && Number(invoice.discount_amount ?? 0) === 0) {
    let discountAmount = null;
    if (founderPercent < 100 && Number(service.unit_price) > 0) {
      const list = Number(service.unit_price) / (1 - founderPercent / 100);
      discountAmount = Math.round((list - Number(service.unit_price)) * 100) / 100;
    } else if (founderPercent >= 100) {
      // %100 kurucu indirimi: hizmetin unit_price'ı 0'dır; liste fiyatı planın güncel fiyatından türetilir (bulunamazsa tutar yazılmaz,
      // döküm "Tam indirim (%100)" etiketiyle tutarsız gösterilir).
      const plan = await findPlan(service.plan_id).catch(() => null);
      const list = plan ? Number(priceForBillingCycle(plan, service.billing_cycle, service.currency ?? "TRY")) : 0;
      discountAmount = Number.isFinite(list) && list > 0 ? Math.round(list * 100) / 100 : null;
    }
    if (founderPercent < 100 ? discountAmount != null : true) {
      await sql`SELECT invoice_set_discount_meta(${invoice.id}, ${"FOUNDER"}, ${null}, ${Math.min(100, founderPercent)}, ${discountAmount})`
        .catch((error) => console.warn(`[invoices] indirim bilgisi yazılamadı: ${error.message}`));
      invoice.discount_kind = "FOUNDER";
      invoice.discount_percent = Math.min(100, founderPercent);
      if (discountAmount != null) invoice.discount_amount = discountAmount;
    }
  }

  if (!shouldPay) return { ...invoice, paid: false };

  const [{ invoice_mark_paid: ok }] = await sql`
    SELECT invoice_mark_paid(${invoice.id}, ${"MANUAL"}, ${"auto"}, ${null})
  `;

  // Ödendikten sonra satırı yeniden okuyoruz: bildirim e-postası durumu ve
  // ödeme tarihini gösteriyor, elimizdeki kopya ise ödeme öncesine ait.
  // Okuma kullanıcı bağlamında: invoices tablosunda RLS var.
  const [fresh] = await withUser(
    invoice.user_id,
    (tx) => tx`SELECT * FROM invoices WHERE id = ${invoice.id}`,
  );
  return { ...(fresh ?? invoice), paid: ok };
}

/** Fatura satırına API'nin hesapladığı tutar dökümünü ekler (liste fiyatı, indirim, net, KDV, toplam); panel yalnız gösterir. */
export const withBreakdown = (row) => ({ ...row, breakdown: invoiceBreakdown(row) });

export function listInvoices(userId) {
  // İlk satırın açıklaması listede "kalemler" sütununu dolduruyor; tüm
  // satırları çekmek yalnızca bunun için gereksiz olurdu.
  return withUser(userId, (tx) => tx`
    SELECT
      i.*,
      s.label AS service_label,
      (
        SELECT il.description
        FROM invoice_lines il
        WHERE il.invoice_id = i.id
        ORDER BY il.sort_order, il.id
        LIMIT 1
      ) AS description
    FROM invoices i
    LEFT JOIN services s ON s.id = i.service_id
    ORDER BY i.issued_at DESC
  `).then((rows) => rows.map(withBreakdown));
}

export async function findInvoice(userId, invoiceId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT i.*, s.label AS service_label, s.is_complimentary_grant
    FROM invoices i
    LEFT JOIN services s ON s.id = i.service_id
    WHERE i.id = ${invoiceId}
  `);
  if (!rows[0]) return undefined;

  const lines = await withUser(userId, (tx) => tx`
    SELECT * FROM invoice_lines WHERE invoice_id = ${invoiceId} ORDER BY sort_order, id
  `);
  const payments = await withUser(userId, (tx) => tx`
    SELECT * FROM payments WHERE invoice_id = ${invoiceId} ORDER BY paid_at DESC
  `);

  return { ...withBreakdown(rows[0]), lines, payments };
}

export class InvoiceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Faturayı öder.
 *
 * Gerçek ödeme sağlayıcısı yokken "Şimdi öde" düğmesi doğrudan buraya
 * geliyor. Sağlayıcı bağlandığında bu fonksiyon sağlayıcının başarı
 * bildiriminden çağrılacak; imza aynı kalıyor.
 */
export async function payInvoice(userId, invoiceId, { method = "MANUAL", provider = null } = {}) {
  const invoice = await findInvoice(userId, invoiceId);
  if (!invoice) throw new InvoiceError("INVOICE_NOT_FOUND", "Fatura bulunamadı");
  if (invoice.status === "PAID") throw new InvoiceError("ALREADY_PAID", "Fatura zaten ödenmiş");
  if (invoice.status !== "UNPAID") {
    throw new InvoiceError("INVOICE_NOT_PAYABLE", "Bu fatura ödenemez");
  }

  const [{ invoice_mark_paid: ok }] = await sql`
    SELECT invoice_mark_paid(${invoiceId}, ${method}, ${provider}, ${null})
  `;
  if (!ok) throw new InvoiceError("ALREADY_PAID", "Fatura zaten ödenmiş");

  return findInvoice(userId, invoiceId);
}

/** Ham token asla saklanmıyor — yalnızca payment_attempts.token_hash. */
const tokenHash = (token) => crypto.createHash("sha256").update(String(token), "utf8").digest("hex");

/**
 * Profildeki telefonu Iyzico'nun beklediği "+90…" biçimine çevirir.
 *
 * `profile.phone` şifre çözüldükten sonra kullanıcının YAZDIĞI hâliyle
 * geliyor (bkz. lib/profile.js — kaydedilen değer normalize edilmemiş,
 * yalnızca kör indeks normalize); burada tekrar normalize ediyoruz.
 */
function iyzicoGsmNumber(phone) {
  let digits = normalizePhone(phone) || "";
  if (digits.startsWith("0")) digits = digits.slice(1);
  if (!digits.startsWith("90")) digits = `90${digits}`;
  return `+${digits}`;
}

/**
 * Iyzico'nun istediği alıcı/adres bilgisini profilden derler.
 *
 * Hiçbir alan UYDURULMUYOR: eksikse PAYMENT_PROFILE_INCOMPLETE fırlatılır
 * ve kullanıcı profiline yönlendirilir (bkz. index.js /invoices/:id/pay).
 */
function iyzicoParty(profile, ip) {
  const identityNumber = isTurkeyCountry(profile.country)
    ? (isValidTurkishNationalId(profile.social_security_number) ? normalizeNationalId(profile.social_security_number) : null)
    : normalizeIdentityDocument(profile.social_security_number);
  const phone = normalizePhone(profile.phone);

  if (
    !profile.name || !profile.surname || !profile.email || !phone || !identityNumber ||
    !profile.address || !profile.city || !profile.country || !profile.zip
  ) {
    throw new InvoiceError("PAYMENT_PROFILE_INCOMPLETE", "Ödeme için profil bilgileri eksik");
  }

  const buyer = {
    id: profile.id,
    name: profile.name,
    surname: profile.surname,
    identityNumber,
    email: profile.email,
    gsmNumber: iyzicoGsmNumber(phone),
    registrationAddress: profile.address,
    city: profile.city,
    country: profile.country,
    zipCode: profile.zip,
    ip: ip || "0.0.0.0",
  };
  const address = {
    contactName: `${profile.name} ${profile.surname}`,
    address: profile.address,
    city: profile.city,
    country: profile.country,
    zipCode: profile.zip,
  };
  return { buyer, address };
}

const IYZICO_CALLBACK_URL = process.env.IYZICO_CALLBACK_URL || "";
const PAYMENTS_ENABLED = process.env.PAYMENTS_ENABLED === "true";

/**
 * Iyzico Checkout Form akışını başlatır.
 *
 * ₺0 fatura (admin hesabı) sağlayıcıya hiç gitmeden anında kapanır — tahsil
 * edilecek bir tutar yok, sorulması anlamsız olurdu. Diğer her fatura için
 * Iyzico'da bir oturum açılır ve müşteri `paymentPageUrl`'e yönlendirilir;
 * fatura burada PAID YAPILMIYOR — o iş yalnızca callback/webhook'ta,
 * sağlayıcının sonucunu doğruladıktan sonra olur (bkz. completeIyzicoCheckout).
 */
export async function startIyzicoPayment(userId, invoiceId, { ip, agreementsAccepted = false } = {}) {
  const invoice = await findInvoice(userId, invoiceId);
  if (!invoice) throw new InvoiceError("INVOICE_NOT_FOUND", "Fatura bulunamadı");
  if (invoice.status === "PAID") throw new InvoiceError("ALREADY_PAID", "Fatura zaten ödenmiş");
  if (invoice.status !== "UNPAID") {
    throw new InvoiceError("INVOICE_NOT_PAYABLE", "Bu fatura ödenemez");
  }

  if (Number(invoice.total) <= 0) {
    // Sıfır tutarlı faturanın meşru kaynağı ya yöneticinin kendi hesabı ya da
    // admin_grant_complimentary_service ile AÇIKÇA bağışlanmış bir hizmettir
    // (bkz. db/041 — is_complimentary_grant, yalnızca o SECURITY DEFINER
    // fonksiyon tarafından set edilir). Yalnızca tutara güvenmek, başka bir
    // sebeple 0'a düşmüş faturayı herkesin kartsız kapatabilmesine yol
    // açardı; rolü ve bağış bayrağını ödeme anında veritabanından
    // yeniden doğruluyoruz. `invoice_mark_paid` aynı kontrolü ikinci
    // savunma hattı olarak kendisi de yapıyor.
    const [{ auth_user_role: role }] = await sql`SELECT auth_user_role(${userId})`;
    if (role !== "admin" && invoice.is_complimentary_grant !== true) {
      throw new InvoiceError(
        "FREE_PAYMENT_FORBIDDEN",
        "Ücretsiz ödeme yalnızca yönetici hesabına ya da bağışlanmış hizmete açıktır",
      );
    }
    return { free: true, invoice: await payInvoice(userId, invoiceId) };
  }

  // Arayüz onayı tek başına yeterli değildir; doğrudan API çağrısıyla
  // ödeme başlatan istemci de ön bilgilendirme ve hizmetin hemen ifasına
  // ilişkin açık onayı göndermek zorunda.
  if (agreementsAccepted !== true) {
    throw new InvoiceError("AGREEMENTS_REQUIRED", "Ödeme sözleşmeleri onaylanmalı");
  }

  // Sağlayıcı sözleşmesi ve production testleri tamamlanana kadar ücretli
  // tahsilatı tek merkezden kapalı tut. Callback/webhook'lar bilerek açık
  // kalır: kilit açıldıktan sonra başlatılmış bir işlemin sonucunu kaybetmek
  // yeni ödeme başlatmaktan daha tehlikelidir.
  if (!PAYMENTS_ENABLED) {
    throw new InvoiceError("PAYMENTS_DISABLED", "Online ödeme şu anda kullanıma kapalı");
  }

  if (!iyzico.isConfigured() || !IYZICO_CALLBACK_URL) {
    throw new InvoiceError("PAYMENT_NOT_CONFIGURED", "Ödeme sağlayıcısı yapılandırılmamış");
  }

  const profile = await getBillingProfile(userId);
  if (!profile) throw new InvoiceError("PROFILE_NOT_FOUND", "Profil bulunamadı");
  const { buyer, address } = iyzicoParty(profile, ip);

  const description = invoice.lines?.[0]?.description ?? invoice.service_label ?? invoice.number;
  const conversationId = crypto.randomUUID();

  // Sağlayıcıya istek atmadan ÖNCE faturayı atomik olarak rezerve ediyoruz.
  // Böylece iki sekme/eşzamanlı istek iki ayrı, ödenebilir Checkout Form
  // üretemez (bkz. db/030_payment_attempt_reservations.sql).
  try {
    const [reservation] = await sql`
      SELECT * FROM payment_attempt_reserve(${invoiceId}, ${userId}, ${conversationId})
    `;
    if (reservation?.status === "PENDING") {
      const existingUrl = decrypt(
        reservation.checkout_url_ciphertext,
        "payment_attempts.checkout_url",
      );
      if (existingUrl) {
        return { free: false, reused: true, paymentPageUrl: existingUrl };
      }
      throw new InvoiceError(
        "PAYMENT_IN_PROGRESS",
        "Bu fatura için açık bir ödeme işlemi zaten var",
      );
    }
    if (reservation?.status === "REVIEW") {
      throw new InvoiceError(
        "PAYMENT_UNDER_REVIEW",
        "Ödemeniz güvenlik incelemesinde; sonuçlanana kadar yeni ödeme başlatılamaz",
      );
    }
  } catch (error) {
    if (error?.message?.includes("PAYMENT_ATTEMPT_ACTIVE")) {
      throw new InvoiceError(
        "PAYMENT_IN_PROGRESS",
        "Bu fatura için açık bir ödeme işlemi zaten var",
      );
    }
    throw error;
  }

  let initialized;
  try {
    initialized = await iyzico.checkoutFormInitialize({
      conversationId,
      price: invoice.total,
      currency: invoice.currency,
      callbackUrl: IYZICO_CALLBACK_URL,
      buyer,
      billingAddress: address,
      shippingAddress: address,
      basketItems: [
        {
          id: invoice.id,
          price: invoice.total,
          name: String(description).slice(0, 200),
          category1: "Hosting",
          itemType: "VIRTUAL",
        },
      ],
    });

    await sql`
      SELECT payment_attempt_activate(
        ${conversationId},
        ${tokenHash(initialized.token)},
        ${encrypt(initialized.paymentPageUrl, "payment_attempts.checkout_url")}
      )
    `;
  } catch (error) {
    // Ağ kopması, imza hatası veya DB hatası yanıtı kaybettirebilir ama
    // sağlayıcı oturumu açmış olabilir. Yeni ödeme başlatmadan önce mutabakat gerekir.
    const uncertain = iyzico.checkoutInitializationMayHaveSucceeded(error, initialized);
    const finalize = uncertain
      ? sql`SELECT payment_attempt_review_initialization(${conversationId})`
      : sql`SELECT payment_attempt_fail_initialization(${conversationId})`;
    await finalize.catch((cleanupError) => {
      console.error("[iyzico] ödeme rezervasyonu temizlenemedi:", cleanupError);
    });
    throw error;
  }

  return { free: false, paymentPageUrl: initialized.paymentPageUrl };
}

/**
 * Iyzico'dan gelen sonucu (callback ya da webhook — ikisi de aynı yolu
 * kullanır) doğrulayıp faturayı kapatır.
 *
 * Tutar/para birimi WEBHOOK'A GÜVENİLMEDEN, her seferinde Iyzico'dan
 * yeniden sorgulanıp imzası doğrulanarak alınıyor — webhook gövdesi zaten
 * tutar taşımıyor (yalnızca kimlik/durum), bu yüzden CF-Retrieve'in
 * kendisi tek güvenilir kaynak.
 */
export async function completeIyzicoCheckout(token, { ip } = {}) {
  const payload = await iyzico.checkoutFormRetrieve({ token, ip });
  const conversationId = payload?.conversationId;
  if (!conversationId) {
    throw new InvoiceError("PAYMENT_RESULT_INVALID", "Iyzico yanıtı eksik");
  }

  const [attempt] = await sql`SELECT * FROM payment_attempt_get_by_conversation(${conversationId})`;
  if (!attempt) {
    throw new InvoiceError("PAYMENT_ATTEMPT_NOT_FOUND", "Ödeme denemesi bulunamadı");
  }

  const hash = tokenHash(token);
  if (hash !== attempt.token_hash) {
    throw new InvoiceError("PAYMENT_TOKEN_MISMATCH", "Ödeme jetonu eşleşmedi");
  }

  // `status: success`, yalnızca sonuç sorgusunun başarılı olduğunu söyler.
  // Reddedilmiş/başarısız bir kartı ödenmiş saymamak için asıl ödeme
  // sonucunu da zorunlu tutuyoruz.
  const paymentStatus = iyzico.paymentResultStatus(payload);
  const succeeded = paymentStatus === "SUCCEEDED";
  const review = paymentStatus === "REVIEW";
  if (succeeded || review) {
    const amountMatches =
      iyzico.trimPrice(payload.paidPrice) === iyzico.trimPrice(attempt.amount) &&
      payload.currency === attempt.currency;
    if (!amountMatches) {
      throw new InvoiceError("PAYMENT_AMOUNT_MISMATCH", "Ödenen tutar faturayla eşleşmiyor");
    }
  }

  const transactionId = payload.itemTransactions?.[0]?.paymentTransactionId ?? null;
  const [result] = await sql`
    SELECT * FROM payment_attempt_complete(
      ${conversationId}, ${hash}, ${paymentStatus},
      ${payload.paymentId ?? null}, ${transactionId},
      ${succeeded || review ? null : (payload.errorMessage || "Ödeme tamamlanamadı")}
    )
  `;

  const invoice = await findInvoice(result.user_id, result.invoice_id);
  if (succeeded && invoice) {
    // E-posta invoices tablosunda değil; kullanıcı bağlamında okunuyor
    // (bkz. lib/invoices.js'teki invoiceForService'in aynı deseni).
    const [row] = await withUser(result.user_id, (tx) => tx`SELECT email FROM users`);
    if (row?.email) void notifyInvoice(row.email, invoice, { paid: true });
  }

  return { succeeded, review, invoice, attempt: result };
}

/** Fatura ve ödeme bildirimleri. Gönderim hatası akışı durdurmuyor. 0 tutarlı faturada para hareketi yok: ne müşteriye ne sahibe e-posta gider. */
export async function notifyInvoice(email, invoice, { paid = false, lang, theme } = {}) {
  if (invoice && Number(invoice.total) === 0) return;
  const send = paid ? sendPaymentMail : sendInvoiceMail;
  await send({ to: email, invoice, lang, theme }).catch((error) => {
    console.warn(`[mail] fatura bildirimi gönderilemedi: ${error.message}`);
  });
  // Sahibe para hareketi bildirimi (fatura kesildi / ödendi): ödeme yolları bu ortak fonksiyondan geçtiği için (sipariş, otomatik
  // ödeme, ücretsiz fatura, iyzico/Paddle sonuçları) her biri kancayı devralır. Dedupe ve Internal/sandbox kuralları billing-notices.js'tedir;
  // atlanırsa faturalama turu (dakikada bir) aynı olayı yine bulur.
  void notifyInvoiceEvent(invoice?.id);
}

/** Vadesi geçmiş, hâlâ ödenmemiş fatura hatırlatması. */
export async function notifyOverdue(email, invoice, { lang, theme } = {}) {
  await sendOverdueMail({ to: email, invoice, lang, theme }).catch((error) => {
    console.warn(`[mail] vade hatırlatması gönderilemedi: ${error.message}`);
  });
}

/** Ödeme gecikmesi yüzünden hizmet askıya alındı bildirimi. */
export async function notifySuspended(email, invoice, { lang, theme, trial = false } = {}) {
  await sendSuspendedMail({ to: email, invoice, lang, theme, trial }).catch((error) => {
    console.warn(`[mail] askıya alma bildirimi gönderilemedi: ${error.message}`);
  });
}

/*
 * Ciro özeti buradan kaldırıldı.
 *
 * Düz `sql` ile invoices tablosunu okuyordu; uygulama rolünde RLS
 * "yalnızca kendi satırın" dediği ve yönetici bağlamı kurulmadığı için
 * hata vermeden HEP SIFIR dönüyordu. Rakamlar artık admin_counts()
 * içinde, RLS'i aşan SECURITY DEFINER fonksiyonundan geliyor.
 */

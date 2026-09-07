import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { sendInvoiceMail, sendPaymentMail, sendOverdueMail, sendSuspendedMail } from "./mailer.js";

/**
 * Faturalar ve ödemeler.
 *
 * Tutar hesabı ve durum geçişleri veritabanındaki fonksiyonlarda: ödeme
 * alınıp faturanın açık kalması ya da fatura kapanıp hizmetin açılmaması
 * gibi yarım durumlar tek işlemde önleniyor (bkz. db/011_invoices.sql).
 */

/** KDV oranı. Değişirse eski faturalar etkilenmez, kendi oranlarını taşırlar. */
export const TAX_RATE = Number(process.env.INVOICE_TAX_RATE || 20);


/**
 *
 */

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
) {
  // `undefined` geçilirse genel ayar geçerli; ücretsiz hizmetler açıkça
  // true geçip ödeme sağlayıcısını beklemiyor.
  const shouldPay = autoPay ?? AUTO_APPROVE;
  const period = cyclePeriod(service.billing_cycle, periodStart);
  const cycleLabel = service.billing_cycle === "YEARLY" ? "yıllık" : "aylık";
  const label = renewal ? "yenileme" : "hizmet bedeli";

  const [invoice] = await sql`
    SELECT * FROM invoice_create_for_service(
      ${service.id}, ${description}, ${service.unit_price},
    )
  `;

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
}

export async function findInvoice(userId, invoiceId) {
  const rows = await withUser(userId, (tx) => tx`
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

export async function notifyInvoice(email, invoice, { paid = false, lang, theme } = {}) {
  const send = paid ? sendPaymentMail : sendInvoiceMail;
  await send({ to: email, invoice, lang, theme }).catch((error) => {
    console.warn(`[mail] fatura bildirimi gönderilemedi: ${error.message}`);
  });
}

/** Vadesi geçmiş, hâlâ ödenmemiş fatura hatırlatması. */
export async function notifyOverdue(email, invoice, { lang, theme } = {}) {
  await sendOverdueMail({ to: email, invoice, lang, theme }).catch((error) => {
    console.warn(`[mail] vade hatırlatması gönderilemedi: ${error.message}`);
  });
}

/** Ödeme gecikmesi yüzünden hizmet askıya alındı bildirimi. */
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

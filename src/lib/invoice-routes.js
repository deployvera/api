/**
 * Fatura okuma uçlarının işleyicileri. index.js içinde `router.get("/invoices", …)` ve
 * `router.get("/invoices/:id", …)` olarak bağlanır; bağımlılıklar enjekte edilebilir olduğundan
 * veritabanı olmadan test edilir (bkz. invoice-routes.smoke.mjs).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value) => typeof value === "string" && UUID_RE.test(value);

/**
 * GET /invoices/:id — UUID olmayan id Postgres cast hatası (500) üretmeden 404 döner.
 * Başkasının geçerli faturası RLS nedeniyle bulunamaz ve aynı 404'ü alır (IDOR davranışı korunur).
 * Beklenmeyen hatada istemciye iç hata metni yazılmaz; ayrıntı yalnız sunucu günlüğündedir.
 */
export function invoiceDetailHandler({ findInvoice, resourceUserId, logger = console }) {
  return async (req, res) => {
    const notFound = () => res.status(404).json({ status: "Invoice not found", code: "INVOICE_NOT_FOUND" });
    if (!isUuid(req.params?.id)) return notFound();
    try {
      const invoice = await findInvoice(resourceUserId(req), req.params.id);
      if (!invoice) return notFound();
      return res.json({ status: "ok", invoice });
    } catch (error) {
      logger.error(`[invoices] fatura okunamadı: ${error?.code || error?.name || "Error"}`);
      return res.status(500).json({ status: "Error loading invoice", code: "INVOICE_LOAD_FAILED" });
    }
  };
}

/** GET /invoices — hata ayrıntısı istemciye yazılmaz. */
export function invoiceListHandler({ listInvoices, logger = console }) {
  return async (req, res) => {
    try {
      return res.json({ status: "ok", invoices: await listInvoices(req.user.id) });
    } catch (error) {
      logger.error(`[invoices] faturalar listelenemedi: ${error?.code || error?.name || "Error"}`);
      return res.status(500).json({ status: "Error listing invoices", code: "INVOICE_LIST_FAILED" });
    }
  };
}

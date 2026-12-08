import sql from "../config/db.js";
import {
  amountFromLowestDenomination, isPaddleConfigured, listAdjustments, listCompletedTransactions, paddleEnvironment,
} from "./paddle.js";

/**
 * Paddle işlemi → paddle_upsert_transaction girdisi. Saf fonksiyon: Paddle'ın en küçük birimli tutarlarını
 * ondalığa çevirir, komisyon/kazanç henüz yoksa null bırakır (Paddle tamamlanma anında ekler).
 */
export function mapTransaction(data, { isSandbox = false } = {}) {
  const totals = data?.details?.totals ?? {};
  const payout = data?.details?.payout_totals ?? {};
  const currency = String(data?.currency_code || totals.currency_code || "USD").toUpperCase();
  const money = (value, code = currency) => (value === null || value === undefined || value === "" ? null : amountFromLowestDenomination(value, code));
  const payoutCurrency = payout.currency_code ? String(payout.currency_code).toUpperCase() : null;
  const captured = (Array.isArray(data?.payments) ? data.payments : []).find((payment) => payment?.status === "captured");
  return {
    transaction_id: String(data?.id || ""),
    status: String(data?.status || ""),
    origin: data?.origin ?? null,
    paddle_invoice_id: data?.invoice_id ?? null,
    paddle_invoice_number: data?.invoice_number ?? null,
    customer_id: data?.customer_id ?? null,
    subscription_id: data?.subscription_id ?? null,
    currency,
    total: money(totals.grand_total ?? totals.total) ?? 0,
    tax: money(totals.tax) ?? 0,
    discount: money(totals.discount) ?? 0,
    fee: money(totals.fee),
    earnings: money(totals.earnings),
    payout_currency: payoutCurrency,
    payout_earnings: payoutCurrency ? money(payout.earnings, payoutCurrency) : null,
    billed_at: data?.billed_at ?? null,
    completed_at: captured?.captured_at ?? data?.billed_at ?? data?.updated_at ?? null,
    is_sandbox: isSandbox,
  };
}

/** Tek işlemi yazar; 'linked' (fatura eşleşti) ya da 'unlinked' döner. */
export async function recordPaddleTransaction(data, { db = sql, isSandbox = false } = {}) {
  const mapped = mapTransaction(data, { isSandbox });
  // ::text::jsonb: postgres.js jsonb parametresini ayrıca serileştirir, doğrudan ::jsonb çift kodlanırdı.
  const [row] = await db`SELECT paddle_upsert_transaction(${JSON.stringify(mapped)}::text::jsonb) AS result`;
  return row?.result ?? "unlinked";
}

/**
 * Paddle'daki tamamlanmış tüm işlemleri yerel kayda çeker (idempotent). Tek işlemdeki hata diğerlerini durdurmaz.
 * Paddle kapalıysa ya da anahtar yoksa hiçbir şey yapmaz.
 */
export async function syncPaddleTransactions({ db = sql, env = process.env, fetchImpl = fetch, logger = console } = {}) {
  if (!isPaddleConfigured(env)) return { skipped: true, fetched: 0, linked: 0, unlinked: 0, failed: 0 };
  const isSandbox = paddleEnvironment(env) === "sandbox";
  const summary = { skipped: false, fetched: 0, linked: 0, unlinked: 0, failed: 0 };
  await listCompletedTransactions(async (page) => {
    for (const transaction of page) {
      summary.fetched += 1;
      try {
        const result = await recordPaddleTransaction(transaction, { db, isSandbox });
        summary[result === "linked" ? "linked" : "unlinked"] += 1;
      } catch (error) {
        summary.failed += 1;
        logger.warn(`[paddle] işlem senkronu başarısız (${String(transaction?.id).slice(0, 40)}): ${error?.message ?? error}`);
      }
    }
  }, { env, fetchImpl });
  return summary;
}

/**
 * Paddle iadesi/düzeltmesi → paddle_upsert_adjustment girdisi. Tutarlar pozitiftir (iade edilen miktar);
 * komisyon/kazanç yoksa null bırakılır.
 */
export function mapAdjustment(data, { isSandbox = false } = {}) {
  const totals = data?.totals ?? {};
  const payout = data?.payout_totals ?? {};
  const currency = String(data?.currency_code || totals.currency_code || "USD").toUpperCase();
  const money = (value, code = currency) => (value === null || value === undefined || value === "" ? null : amountFromLowestDenomination(value, code));
  const payoutCurrency = payout.currency_code ? String(payout.currency_code).toUpperCase() : null;
  return {
    adjustment_id: String(data?.id || ""),
    transaction_id: String(data?.transaction_id || ""),
    action: String(data?.action || ""),
    type: data?.type ?? null,
    status: String(data?.status || ""),
    reason: data?.reason ?? null,
    currency,
    subtotal: money(totals.subtotal) ?? 0,
    tax: money(totals.tax) ?? 0,
    total: money(totals.total) ?? 0,
    fee: money(totals.fee),
    earnings: money(totals.earnings),
    payout_currency: payoutCurrency,
    payout_earnings: payoutCurrency ? money(payout.earnings, payoutCurrency) : null,
    created_at: data?.created_at ?? null,
    is_sandbox: isSandbox,
  };
}

/** Tek iadeyi yazar; 'refunded' (fatura kapandı) ya da 'recorded' döner. */
export async function recordPaddleAdjustment(data, { db = sql, isSandbox = false } = {}) {
  const mapped = mapAdjustment(data, { isSandbox });
  const [row] = await db`SELECT paddle_upsert_adjustment(${JSON.stringify(mapped)}::text::jsonb) AS result`;
  return row?.result ?? "recorded";
}

/** Paddle'daki tüm iadeleri yerel kayda çeker (idempotent). Tek iadedeki hata diğerlerini durdurmaz. */
export async function syncPaddleAdjustments({ db = sql, env = process.env, fetchImpl = fetch, logger = console } = {}) {
  if (!isPaddleConfigured(env)) return { skipped: true, fetched: 0, refunded: 0, recorded: 0, failed: 0 };
  const isSandbox = paddleEnvironment(env) === "sandbox";
  const summary = { skipped: false, fetched: 0, refunded: 0, recorded: 0, failed: 0 };
  await listAdjustments(async (page) => {
    for (const adjustment of page) {
      summary.fetched += 1;
      try {
        const result = await recordPaddleAdjustment(adjustment, { db, isSandbox });
        summary[result === "refunded" ? "refunded" : "recorded"] += 1;
      } catch (error) {
        summary.failed += 1;
        logger.warn(`[paddle] iade senkronu başarısız (${String(adjustment?.id).slice(0, 40)}): ${error?.message ?? error}`);
      }
    }
  }, { env, fetchImpl });
  return summary;
}

/** İşlemler önce (faturalar bağlansın), sonra iadeler. */
export async function syncPaddleAll(options = {}) {
  const transactions = await syncPaddleTransactions(options);
  const adjustments = await syncPaddleAdjustments(options);
  return { transactions, adjustments };
}

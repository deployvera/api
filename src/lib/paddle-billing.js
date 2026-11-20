import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import {
  amountFromLowestDenomination,
  createCustomerPortalSession,
  envPaddlePriceMap,
  isPaddleConfigured,
  isPaddleEnabled,
  paddleEnvironment,
  PaddleError,
  PaddleWebhookAuthError,
  verifyWebhookSignature,
} from "./paddle.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Paddle aboneliği o anda ücretli erişim hakkı veriyor mu?
 *
 * `scheduled_change` (dönem sonunda iptal/duraklatma) erişimi KESMEZ;
 * yalnızca durum gerçekten `canceled` / `paused` olduğunda kesilir.
 */
export function hasPaddleSubscriptionAccess(subscription, { revokeOnPastDue = false } = {}) {
  const status = String(subscription?.status || "").trim().toLowerCase();
  if (status === "active" || status === "trialing") return true;
  if (status === "past_due") return !revokeOnPastDue;
  return false;
}

export async function getPaddleClientConfig({ env = process.env, db = sql } = {}) {
  if (!isPaddleEnabled(env)) {
    return { enabled: false, environment: null, clientToken: null, plans: [] };
  }
  const environment = paddleEnvironment(env);
  const clientToken = String(env.PADDLE_CLIENT_TOKEN ?? "").trim();
  if (!clientToken) {
    throw new PaddleError("PADDLE_NOT_CONFIGURED", "PADDLE_CLIENT_TOKEN tanımlı değil");
  }
  const envMap = envPaddlePriceMap(env);
  const rows = await db`
    SELECT id, name, paddle_product_id, paddle_monthly_price_id, paddle_yearly_price_id,
           cpu_limit, memory_mb, disk_gb, app_quota, active
    FROM plans
    WHERE active = true AND category = 'container' AND id <> 'container-free'
    ORDER BY sort_order, id
  `;
  const plans = rows.map((row) => {
    const override = envMap[row.id];
    return {
      planId: row.id,
      name: row.name,
      productId: override?.productId || row.paddle_product_id || null,
      monthlyPriceId: override?.monthlyPriceId || row.paddle_monthly_price_id || null,
      yearlyPriceId: override?.yearlyPriceId || row.paddle_yearly_price_id || null,
      cpuLimit: row.cpu_limit,
      memoryMb: row.memory_mb,
      diskGb: row.disk_gb,
      appQuota: row.app_quota,
    };
  }).filter((item) => item.monthlyPriceId || item.yearlyPriceId);

}

export async function preparePaddleCheckout(
  userId,
  { env = process.env, db = sql } = {},
) {
  if (!isPaddleConfigured(env)) {
    throw new PaddleError("PADDLE_NOT_CONFIGURED", "Paddle ödeme altyapısı etkin değil");
  }
  if (agreementsAccepted !== true) {
    throw new PaddleError("AGREEMENTS_REQUIRED", "Ödeme sözleşmeleri onaylanmalı");
  }

  const environment = paddleEnvironment(env);
  const clientToken = String(env.PADDLE_CLIENT_TOKEN ?? "").trim();
  const cycle = String(billingCycle || "MONTHLY").toUpperCase();
  if (!["MONTHLY", "YEARLY"].includes(cycle)) {
    throw new PaddleError("INVALID_CYCLE", "billingCycle MONTHLY veya YEARLY olmalı");
  }

  let resolvedPlanId = planId || null;
  let resolvedCycle = cycle;
  let verifiedInvoiceId = null;

  if (invoiceId) {
    if (!UUID_RE.test(String(invoiceId))) {
      throw new PaddleError("INVOICE_NOT_FOUND", "Fatura bulunamadı");
    }
    const [inv] = await withUser(userId, (tx) => tx`
      FROM invoices i
      LEFT JOIN services s ON s.id = i.service_id
      WHERE i.id = ${invoiceId}
    `);
    if (!inv) throw new PaddleError("INVOICE_NOT_FOUND", "Fatura bulunamadı");
    if (inv.status === "PAID") throw new PaddleError("ALREADY_PAID", "Fatura zaten ödenmiş");
    if (inv.status !== "UNPAID") throw new PaddleError("INVOICE_NOT_PAYABLE", "Bu fatura ödenemez");
    verifiedInvoiceId = inv.id;
    if (inv.billing_cycle) resolvedCycle = String(inv.billing_cycle).toUpperCase();
  }

  if (!resolvedPlanId || resolvedPlanId === "container-free") {
    throw new PaddleError("PLAN_NOT_FOUND", "Geçerli bir ücretli plan seçilmelidir");
  }
  const plan = await findPlan(resolvedPlanId);
  if (!plan) throw new PaddleError("PLAN_NOT_FOUND", "Plan bulunamadı");

  const override = envPaddlePriceMap(env)[plan.id];
  const priceId = resolvedCycle === "YEARLY"
    ? (override?.yearlyPriceId || plan.paddle_yearly_price_id || null)
    : (override?.monthlyPriceId || plan.paddle_monthly_price_id || null);
  if (!priceId) {
    throw new PaddleError("PADDLE_PRICE_NOT_CONFIGURED", "Seçilen plan için Paddle fiyat kimliği tanımlı değil");
  }

    withUser(userId, (tx) => tx`SELECT email FROM users WHERE id = ${userId}`),
    withUser(userId, (tx) => tx`SELECT customer_id FROM paddle_customers WHERE user_id = ${userId}`),
  ]);
  const panelUrl = String(env.PANEL_URL || "").trim().replace(/\/+$/, "");
  const successUrl = String(env.PADDLE_SUCCESS_URL || (panelUrl ? `${panelUrl}/welcome` : "/welcome")).trim();
  const cleanLabel = typeof label === "string" ? label.trim().slice(0, 120) : "";
  return {
    environment,
    clientToken,
    priceId,
    planId: plan.id,
    billingCycle: resolvedCycle,
    customerId: customerRow?.customer_id || null,
    customerEmail: userRow?.email || null,
    successUrl,
    customData: {
      userId,
      planId: plan.id,
      billingCycle: resolvedCycle,
      ...(verifiedInvoiceId ? { invoiceId: verifiedInvoiceId } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    },
  };
}

export async function createPaddlePortalUrl(userId, { env = process.env, portalFn = createCustomerPortalSession } = {}) {
  if (!isPaddleEnabled(env)) {
    throw new PaddleError("PADDLE_NOT_CONFIGURED", "Paddle ödeme altyapısı etkin değil");
  }
  paddleEnvironment(env);

  const [customer] = await withUser(userId, (tx) => tx`
    SELECT customer_id FROM paddle_customers WHERE user_id = ${userId}
  `);
  if (!customer?.customer_id) {
    throw new PaddleError("PADDLE_CUSTOMER_NOT_FOUND", "Bu hesaba bağlı bir Paddle aboneliği bulunamadı");
  }
  const subscriptions = await withUser(userId, (tx) => tx`
    SELECT subscription_id FROM paddle_subscriptions
    WHERE user_id = ${userId} AND status <> 'canceled'
    ORDER BY updated_at DESC
    LIMIT 20
  `);
  return portalFn(
    customer.customer_id,
    subscriptions.map((s) => s.subscription_id),
    { env },
  );
}

function parseIsoTimestamp(value) {
  if (!value || typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeCustomData(data) {
  const custom = data?.custom_data;
  if (!custom || typeof custom !== "object" || Array.isArray(custom)) {
  }
  const userId = UUID_RE.test(String(custom.userId || "")) ? String(custom.userId) : null;
  const invoiceId = UUID_RE.test(String(custom.invoiceId || "")) ? String(custom.invoiceId) : null;
  const billingCycle = ["MONTHLY", "YEARLY"].includes(String(custom.billingCycle || "").toUpperCase())
    ? String(custom.billingCycle).toUpperCase()
    : null;
  const label = typeof custom.label === "string" && custom.label.trim() ? custom.label.trim().slice(0, 120) : null;
}

  const interval = String(item?.price?.billing_cycle?.interval || "").toLowerCase();
}

  }
  return null;
}

export async function processPaddleWebhook(
  { rawBody, signature },
  {
    env = process.env,
    db = sql,
    stopDeployments = null,
    stopDatabases = null,
    onPaymentCompleted = null,
    logger = console,
  } = {},
) {
  const secret = String(env.PADDLE_WEBHOOK_SECRET ?? "").trim();
  verifyWebhookSignature(rawBody, secret, signature);

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody);
  let event;
  try {
    event = JSON.parse(rawText);
  } catch {
    throw new PaddleError("PADDLE_PAYLOAD_INVALID", "Geçersiz JSON gövdesi");
  }

  const eventId = typeof event?.event_id === "string" ? event.event_id.trim() : "";
  const eventType = typeof event?.event_type === "string" ? event.event_type.trim() : "";
  if (!eventId || !eventType) {
    throw new PaddleError("PADDLE_PAYLOAD_INVALID", "event_id veya event_type eksik");
  }
  const occurredAt = parseIsoTimestamp(event?.occurred_at) ?? new Date().toISOString();
  const data = event?.data ?? {};

  const [{ paddle_claim_webhook_event: claimed }] = await db`
    SELECT paddle_claim_webhook_event(${eventId}, ${eventType}, ${occurredAt}::timestamptz)
  `;
  if (!claimed) {
    return { handled: true, duplicate: true, eventId, eventType };
  }

  try {
    const custom = normalizeCustomData(data);

    if (eventType === "customer.created" || eventType === "customer.updated") {
      const customerId = String(data?.id || "").trim();
      const email = typeof data?.email === "string" ? data.email.trim().toLowerCase() : "";
      let userId = custom.userId;
      if (!userId && email) {
        const [row] = await db`SELECT paddle_resolve_user_by_email(${email}) AS user_id`;
        userId = row?.user_id || null;
      }
      if (!userId || !customerId) {
        return { handled: false, ignored: true, reason: "user-not-matched", eventId, eventType };
      }
      await db`SELECT * FROM paddle_upsert_customer(${customerId}, ${userId}::uuid, ${email})`;
      return { handled: true, eventId, eventType, userId };
    }

    if (eventType.startsWith("subscription.")) {
      const subscriptionId = String(data?.id || "").trim();
      const customerId = String(data?.customer_id || "").trim();
      const firstItem = Array.isArray(data?.items) ? data.items[0] : null;

      const [outcome] = await db`
        SELECT * FROM paddle_upsert_subscription(
          ${subscriptionId},
          ${customerId},
          ${custom.userId}::uuid,
          ${String(data?.status || "").toLowerCase()},
          ${priceId},
          ${productId},
          ${planHint},
          ${billingCycle},
          ${data?.scheduled_change?.action || null},
          ${parseIsoTimestamp(data?.scheduled_change?.effective_at)}::timestamptz,
          ${parseIsoTimestamp(data?.current_billing_period?.starts_at)}::timestamptz,
          ${parseIsoTimestamp(data?.current_billing_period?.ends_at)}::timestamptz,
          ${eventId},
          ${occurredAt}::timestamptz,
          ${custom.label},
        )
      `;
      if (outcome?.should_stop_resources && outcome?.service_id && outcome?.user_id) {
        const stopDeps = stopDeployments ?? (await import("./deployments.js")).stopAllForService;
        const stopDbs = stopDatabases ?? (await import("./managed-databases.js")).stopAllManagedDatabasesForService;
        await Promise.allSettled([
          stopDeps(outcome.user_id, outcome.service_id),
          stopDbs(outcome.user_id, outcome.service_id),
        ]);
      }
      return { handled: true, eventId, eventType, outcome };
    }

    if (eventType === "transaction.completed") {
      const transactionId = String(data?.id || "").trim();
      const customerId = String(data?.customer_id || "").trim();
      const subscriptionId = typeof data?.subscription_id === "string" && data.subscription_id.trim()
        ? data.subscription_id.trim()
        : null;
      const firstItem = Array.isArray(data?.items) ? data.items[0] : null;
      const currencyCode = String(data?.currency_code || data?.details?.totals?.currency_code || "USD").toUpperCase();
      const totals = data?.details?.totals ?? {};
      const tax = amountFromLowestDenomination(totals.tax ?? 0, currencyCode);

      const [outcome] = await db`
        SELECT * FROM paddle_record_transaction_completed(
          ${transactionId},
          ${customerId},
          ${custom.userId}::uuid,
          ${subscriptionId},
          ${planHint},
          ${priceId},
          ${productId},
          ${billingCycle},
          ${currencyCode},
          ${subtotal},
          ${tax},
          ${total},
          ${parseIsoTimestamp(data?.billing_period?.starts_at)}::timestamptz,
          ${parseIsoTimestamp(data?.billing_period?.ends_at)}::timestamptz,
        )
      `;
      if (outcome?.newly_paid && outcome?.user_id && onPaymentCompleted) {
          logger.warn(`[paddle] ödeme sonrası bildirim/ölçüm hatası: ${err?.message ?? err}`);
        }
      }
      return { handled: true, eventId, eventType, outcome };
    }

    return { handled: false, ignored: true, eventId, eventType };
  } catch (error) {
    // Geçici/işlenemeyen hatalarda event kilidini bırak ki Paddle yeniden denediğinde işlenebilsin.
    await db`SELECT paddle_release_webhook_event(${eventId})`.catch(() => {});
    throw error;
  }
}

export { PaddleError, PaddleWebhookAuthError };

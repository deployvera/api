import { resolveUpgradeDiscountCode, upgradeOfferPublic } from "./upgrade-discount.js";
import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { findInvoice } from "./invoices.js";
import { sendPaymentMail } from "./mailer.js";
import { findPlan, founderOfferStatus } from "./services.js";
import {
  amountFromLowestDenomination,
  createCustomerPortalSession,
  envPaddlePriceMap,
  getDiscount,
  getTransactionInvoicePdf,
  isPaddleConfigured,
  isPaddleEnabled,
  paddleEnvironment,
  PaddleError,
  PaddleWebhookAuthError,
  verifyWebhookSignature,
} from "./paddle.js";
import { recordPaddleAdjustment, recordPaddleTransaction } from "./paddle-transactions.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOUNDER_CACHE_TTL_MS = 15_000;
let founderCache = { key: "", expiresAt: 0, value: null };

export function invalidatePaddleFounderCache() {
  founderCache = { key: "", expiresAt: 0, value: null };
}

async function resolveAdminTestDiscountId({ env = process.env, db = sql } = {}) {
  const fromEnv = String(env.PADDLE_ADMIN_TEST_DISCOUNT_ID ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const [row] = await db`SELECT paddle_admin_test_discount_id() AS discount_id`;
    const fromDb = String(row?.discount_id ?? "").trim();
    return fromDb || null;
  } catch {
    return null;
  }
}

async function resolveFounderDiscountId({ env = process.env, db = sql } = {}) {
  const fromEnv = String(env.PADDLE_FOUNDER_DISCOUNT_ID ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const [row] = await db`SELECT paddle_founder_discount_id() AS discount_id`;
    const fromDb = String(row?.discount_id ?? "").trim();
    return fromDb || null;
  } catch {
    return null;
  }
}

/**
 * Kurucu indiriminin canlı kontenjanını Paddle API (`/discounts/:id`) ve
 * yerel veritabanı (`founder_offer_status()`) üzerinden hesaplar.
 */
export async function getPaddleFounderOffer({
  env = process.env,
  db = sql,
  getDiscountFn = getDiscount,
  founderOfferFn = null,
  nowMs = Date.now(),
} = {}) {
  const fetchDbOffer = founderOfferFn ?? (db ? founderOfferStatus : null);
  const dbOffer = fetchDbOffer ? await fetchDbOffer().catch(() => null) : null;
  const dbTotal = Number(dbOffer?.total ?? 10);
  const dbClaimed = Number(dbOffer?.claimed ?? 0);
  const dbRemaining = Number(dbOffer?.remaining ?? Math.max(0, dbTotal - dbClaimed));
  const dbPercent = Number(dbOffer?.discount_percent ?? 50);

  if (!isPaddleConfigured(env)) {
    return {
      active: dbRemaining > 0 && dbPercent > 0,
      discountId: null,
      discountPercent: dbPercent,
      total: dbTotal,
      claimed: dbClaimed,
      remaining: dbRemaining,
      source: "db",
    };
  }

  const discountId = await resolveFounderDiscountId({ env, db });
  if (!discountId) {
    return {
      active: false,
      discountId: null,
      discountPercent: dbPercent,
      total: dbTotal,
      claimed: dbClaimed,
      remaining: dbRemaining,
      source: "db",
    };
  }

  const cacheKey = `${paddleEnvironment(env)}:${discountId}`;
  if (getDiscountFn === getDiscount && founderCache.key === cacheKey && founderCache.expiresAt > nowMs && founderCache.value) {
    return founderCache.value;
  }

  try {
    const discount = await getDiscountFn(discountId, { env });
    const usageLimitRaw = Number(discount?.usage_limit);
    const total = Number.isFinite(usageLimitRaw) && usageLimitRaw > 0 ? usageLimitRaw : dbTotal;
    const timesUsedRaw = Number(discount?.times_used);
    const claimed = Number.isFinite(timesUsedRaw) && timesUsedRaw >= 0 ? timesUsedRaw : 0;
    const remaining = Math.max(0, total - claimed);
    const discountPercent = discount?.type === "percentage"
      ? Number(discount?.amount || dbPercent)
      : dbPercent;
    const active = String(discount?.status || "").toLowerCase() === "active"
      && discount?.enabled_for_checkout === true
      && remaining > 0
      && discountPercent > 0;

    const value = {
      active,
      discountId: active ? discountId : null,
      discountPercent,
      total,
      claimed,
      remaining,
      source: "paddle",
    };
    if (getDiscountFn === getDiscount) {
      founderCache = { key: cacheKey, expiresAt: nowMs + FOUNDER_CACHE_TTL_MS, value };
    }
    return value;
  } catch {
    return {
      active: false,
      discountId: null,
      discountPercent: dbPercent,
      total: dbTotal,
      claimed: dbClaimed,
      remaining: dbRemaining,
      source: "db",
    };
  }
}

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

  const founderOffer = await getPaddleFounderOffer({ env, db });
  return { enabled: true, environment, clientToken, plans, founderOffer, upgradeOffer: upgradeOfferPublic(env) };
}

const SETUP_PACKAGES = new Set(["golive"]);

/**
 * Tek seferlik kurulum hizmeti (Canlıya alma) için Paddle checkout bilgisi. Fiyat kimliği paddle_setup_prices
 * tablosundadır; yoksa ödeme başlatılmaz. Ödeme sonrası webhook, operatör için destek talebi açar.
 */
export async function prepareSetupCheckout(
  userId,
  { packageId, agreementsAccepted = false } = {},
  { env = process.env, db = sql, findPriceId = null } = {},
) {
  if (!isPaddleConfigured(env)) throw new PaddleError("PADDLE_NOT_CONFIGURED", "Paddle ödeme altyapısı etkin değil");
  if (agreementsAccepted !== true) throw new PaddleError("AGREEMENTS_REQUIRED", "Ödeme sözleşmeleri onaylanmalı");
  if (!SETUP_PACKAGES.has(packageId)) throw new PaddleError("SETUP_PACKAGE_NOT_FOUND", "Kurulum paketi bulunamadı");
  const priceId = findPriceId
    ? await findPriceId(packageId)
    : (await db`SELECT paddle_setup_price_id(${packageId}) AS price_id`.then((rows) => rows[0]?.price_id).catch(() => null));
  if (!priceId) throw new PaddleError("PADDLE_PRICE_NOT_CONFIGURED", "Bu kurulum paketi için Paddle fiyatı tanımlı değil");
  const [userRow] = await withUser(userId, (tx) => tx`SELECT email FROM users WHERE id = ${userId}`);
  const [customerRow] = await withUser(userId, (tx) => tx`SELECT customer_id FROM paddle_customers WHERE user_id = ${userId}`);
  const panelUrl = String(env.PANEL_URL || "").trim().replace(/\/+$/, "");
  return {
    environment: paddleEnvironment(env),
    clientToken: String(env.PADDLE_CLIENT_TOKEN ?? "").trim(),
    priceId,
    discountId: null,
    customerId: customerRow?.customer_id || null,
    customerEmail: userRow?.email || null,
    successUrl: String(env.PADDLE_SETUP_SUCCESS_URL || (panelUrl ? `${panelUrl}/clientarea/support` : "/clientarea/support")).trim(),
    customData: { userId, kind: "setup", package: packageId },
  };
}

export async function preparePaddleCheckout(
  userId,
  { planId, billingCycle = "MONTHLY", invoiceId = null, agreementsAccepted = false, label = null, adminTestFree = false, discountCode = null } = {},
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
  let invMeta = null;

  if (invoiceId) {
    if (!UUID_RE.test(String(invoiceId))) {
      throw new PaddleError("INVOICE_NOT_FOUND", "Fatura bulunamadı");
    }
    const [inv] = await withUser(userId, (tx) => tx`
      SELECT i.id, i.status, i.total, i.billing_kind, s.plan_id, s.billing_cycle, s.discount_percent
      FROM invoices i
      LEFT JOIN services s ON s.id = i.service_id
      WHERE i.id = ${invoiceId}
    `);
    if (!inv) throw new PaddleError("INVOICE_NOT_FOUND", "Fatura bulunamadı");
    if (inv.status === "PAID") throw new PaddleError("ALREADY_PAID", "Fatura zaten ödenmiş");
    if (inv.status !== "UNPAID") throw new PaddleError("INVOICE_NOT_PAYABLE", "Bu fatura ödenemez");
    verifiedInvoiceId = inv.id;
    invMeta = inv;
    resolvedPlanId = inv.plan_id;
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

  const wantsAdminTest = adminTestFree === true;
  const [[roleRow], [userRow], [customerRow]] = await Promise.all([
    wantsAdminTest ? db`SELECT auth_user_role(${userId}::uuid) AS role` : Promise.resolve([null]),
    withUser(userId, (tx) => tx`SELECT email FROM users WHERE id = ${userId}`),
    withUser(userId, (tx) => tx`SELECT customer_id FROM paddle_customers WHERE user_id = ${userId}`),
  ]);
  const isAdmin = String(roleRow?.role || "").toLowerCase() === "admin";
  if (wantsAdminTest && !isAdmin) {
    throw new PaddleError("ADMIN_REQUIRED", "Yönetici %100 test indirimi yalnızca yöneticilere açıktır");
  }

  let discountId = null;
  let appliedDiscountCode = null;
  if (wantsAdminTest && isAdmin) {
    discountId = await resolveAdminTestDiscountId({ env, db });
    if (!discountId) {
      throw new PaddleError("PADDLE_DISCOUNT_NOT_CONFIGURED", "Yönetici %100 test indirimi tanımlı değil");
    }
  } else {
    // İlk sipariş (doğrudan veya INITIAL fatura) ya da halihazırda kurucu indirimli hizmet için otomatik uygula.
    const eligibleForFounder = !invMeta
      || String(invMeta.billing_kind || "").toUpperCase() === "INITIAL"
      || Number(invMeta.discount_percent ?? 0) > 0;
    // Yükseltme kodu: yalnızca yapılandırılmış ve etkin kod kabul edilir; geçersizse sessizce yok sayılır.
    if (eligibleForFounder) appliedDiscountCode = resolveUpgradeDiscountCode(discountCode, env);
    if (eligibleForFounder && !appliedDiscountCode) {
      const founderOffer = await getPaddleFounderOffer({ env, db });
      if (founderOffer?.active && founderOffer.discountId) {
        discountId = founderOffer.discountId;
      } else {
        // 100. kullanıcı ödülü (db/190): kurucu kontenjanı dolsa da aynı ömür boyu %50 indirim uygulanır
        // (Paddle'daki kullanım sınırı yine geçerli).
        const [award] = await db`SELECT user_has_milestone_award(${userId}::uuid) AS awarded`.catch(() => [null]);
        if (award?.awarded) discountId = await resolveFounderDiscountId({ env, db }).catch(() => null);
      }
    }
  }

  const panelUrl = String(env.PANEL_URL || "").trim().replace(/\/+$/, "");
  const successUrl = String(env.PADDLE_SUCCESS_URL || (panelUrl ? `${panelUrl}/welcome` : "/welcome")).trim();
  const cleanLabel = typeof label === "string" ? label.trim().slice(0, 120) : "";
  return {
    environment,
    clientToken,
    priceId,
    planId: plan.id,
    billingCycle: resolvedCycle,
    discountId,
    discountCode: appliedDiscountCode,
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
    return { userId: null, invoiceId: null, billingCycle: null, label: null, kind: null, packageId: null };
  }
  const userId = UUID_RE.test(String(custom.userId || "")) ? String(custom.userId) : null;
  const invoiceId = UUID_RE.test(String(custom.invoiceId || "")) ? String(custom.invoiceId) : null;
  const billingCycle = ["MONTHLY", "YEARLY"].includes(String(custom.billingCycle || "").toUpperCase())
    ? String(custom.billingCycle).toUpperCase()
    : null;
  const label = typeof custom.label === "string" && custom.label.trim() ? custom.label.trim().slice(0, 120) : null;
  const kind = custom.kind === "setup" ? "setup" : null;
  const packageId = kind && custom.package === "golive" ? "golive" : null;
  return { userId, invoiceId, billingCycle, label, kind, packageId };
}

/**
 * custom_data tarayıcıdan gelir ve değiştirilebilir; plan ile dönem yalnız Paddle'ın bildirdiği fiyattan çıkar.
 * Ortam değişkeni eşlemesi veritabanındaki kimliklerden önce gelir. Tanınmayan fiyatta planId null kalır.
 */
async function resolvePaidItem(item, customCycle, { env, db }) {
  const priceId = String(item?.price?.id || item?.price_id || "").trim();
  const productId = String(item?.price?.product_id || item?.product?.id || "").trim();
  const candidates = [
    ...Object.entries(envPaddlePriceMap(env)).map(([id, cfg]) => ({ id, ...cfg })),
    ...(await db`
      SELECT id, paddle_product_id AS "productId", paddle_monthly_price_id AS "monthlyPriceId",
             paddle_yearly_price_id AS "yearlyPriceId"
      FROM plans WHERE paddle_product_id IS NOT NULL OR paddle_monthly_price_id IS NOT NULL OR paddle_yearly_price_id IS NOT NULL
    `),
  ];
  const plan = (priceId && candidates.find((c) => c.monthlyPriceId === priceId || c.yearlyPriceId === priceId))
    || (productId && candidates.find((c) => c.productId === productId))
    || null;
  const interval = String(item?.price?.billing_cycle?.interval || "").toLowerCase();
  let billingCycle = customCycle || "MONTHLY";
  if (interval === "year" || (priceId && plan?.yearlyPriceId === priceId)) billingCycle = "YEARLY";
  else if (interval === "month" || (priceId && plan?.monthlyPriceId === priceId)) billingCycle = "MONTHLY";
  return { priceId, productId, planId: plan?.id ?? null, billingCycle };
}

/** Fatura ancak ödenen plan ve dönemle aynıysa bu ödemeye bağlanır; değilse ödeme kendi planına işlenir. */
async function payableInvoiceId(custom, paid, logger) {
  if (!custom.invoiceId || !custom.userId) return null;
  const [inv] = await withUser(custom.userId, (tx) => tx`
    SELECT s.plan_id, s.billing_cycle FROM invoices i JOIN services s ON s.id = i.service_id WHERE i.id = ${custom.invoiceId}
  `);
  if (inv && paid.planId && inv.plan_id === paid.planId && String(inv.billing_cycle).toUpperCase() === paid.billingCycle) {
    return custom.invoiceId;
  }
  logger.error(`[paddle] fatura ödenen fiyatla uyuşmuyor, bağlanmadı: fatura ${custom.invoiceId}, fiyat ${paid.priceId || "yok"}`);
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
    // Ödeme başarısız / past_due: sahibe bildirim (billing-notices.js notifyOwnerPaymentProblem). Hata webhook'u bozmaz.
    onPaymentFailed = null,
    onSetupPaid = null,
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
    // Yenileme ödemesi gecikirse (past_due) aksi açıkça belirtilmedikçe erişimi askıya al.
    const revokeOnPastDue = String(env.PADDLE_REVOKE_ON_PAST_DUE ?? "true").trim().toLowerCase() !== "false";
    const isSandbox = paddleEnvironment(env) === "sandbox";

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
      const paid = await resolvePaidItem(firstItem, custom.billingCycle, { env, db });
      const { priceId, productId, billingCycle, planId: planHint } = paid;
      const invoiceId = await payableInvoiceId(custom, paid, logger);
      const currencyCode = String(data?.currency_code || "USD").toUpperCase();
      const subTotals = data?.recurring_transaction_details?.totals ?? data?.next_transaction?.details?.totals ?? null;
      let subUnitPrice = null;
      if (subTotals && (subTotals.grand_total != null || subTotals.total != null)) {
        subUnitPrice = amountFromLowestDenomination(subTotals.grand_total ?? subTotals.total, currencyCode);
      }
      let subDiscountPercent = null;
      const rawDiscount = data?.discount;
      if (rawDiscount?.type === "percentage" && Number.isFinite(Number(rawDiscount.amount))) {
        subDiscountPercent = Math.min(100, Math.max(0, Number(rawDiscount.amount)));
      } else if (data?.discount_id && isPaddleConfigured(env)) {
        const dObj = await getDiscount(data.discount_id, { env }).catch(() => null);
        if (dObj?.type === "percentage" && Number.isFinite(Number(dObj.amount))) {
          subDiscountPercent = Math.min(100, Math.max(0, Number(dObj.amount)));
        }
      }
      if (subUnitPrice == null && subDiscountPercent === 100) {
        subUnitPrice = 0;
      }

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
          ${currencyCode},
          ${data?.scheduled_change?.action || null},
          ${parseIsoTimestamp(data?.scheduled_change?.effective_at)}::timestamptz,
          ${parseIsoTimestamp(data?.current_billing_period?.starts_at)}::timestamptz,
          ${parseIsoTimestamp(data?.current_billing_period?.ends_at)}::timestamptz,
          ${eventId},
          ${occurredAt}::timestamptz,
          ${custom.label},
          ${revokeOnPastDue},
          ${invoiceId}::uuid,
          ${isSandbox},
          ${subUnitPrice},
          ${subDiscountPercent}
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
      invalidatePaddleFounderCache();
      // Yenileme tahsilatı başarısız (Paddle past_due): sahibe bildirim. Anahtar abonelik + dönem sonudur; aynı dönem için tekrarlanan
      // past_due güncellemeleri tek e-posta üretir.
      if (onPaymentFailed && String(data?.status || "").toLowerCase() === "past_due") {
        try {
          await onPaymentFailed({
            dedupeKey: `paddle-pastdue:${subscriptionId}:${data?.current_billing_period?.ends_at ?? ""}`,
            userId: custom.userId || outcome?.user_id || null, paddleCustomerId: customerId || null,
            amount: subUnitPrice, currency: currencyCode, sandbox: isSandbox, reason: "Paddle aboneliği past_due (yenileme tahsilatı başarısız)",
          });
        } catch (err) { logger.warn(`[paddle] ödeme sorunu bildirimi hatası: ${err?.message ?? err}`); }
      }
      return { handled: true, eventId, eventType, outcome };
    }

    if (eventType === "transaction.payment_failed") {
      const currencyCode = String(data?.currency_code || data?.details?.totals?.currency_code || "USD").toUpperCase();
      const total = amountFromLowestDenomination(data?.details?.totals?.grand_total ?? data?.details?.totals?.total ?? 0, currencyCode);
      const code = String(data?.payments?.find?.((p) => p?.error_code)?.error_code ?? "").slice(0, 80);
      if (onPaymentFailed) {
        try {
          await onPaymentFailed({
            dedupeKey: `paddle:${eventId}`, userId: custom.userId || null, paddleCustomerId: String(data?.customer_id || "") || null,
            amount: total, currency: currencyCode, sandbox: isSandbox, reason: code ? `Paddle hata kodu: ${code}` : "Paddle ödemesi başarısız",
          });
        } catch (err) { logger.warn(`[paddle] ödeme sorunu bildirimi hatası: ${err?.message ?? err}`); }
      }
      return { handled: true, eventId, eventType };
    }

    // Kurulum da yalnız kurulum fiyatı ödendiyse açılır; değilse ödeme aşağıda kendi planına işlenir.
    const setupPriceId = eventType === "transaction.completed" && custom.kind === "setup" && custom.packageId
      ? (await db`SELECT paddle_setup_price_id(${custom.packageId}) AS price_id`)[0]?.price_id
      : null;
    if (setupPriceId && setupPriceId === (data?.items?.[0]?.price?.id || data?.items?.[0]?.price_id)) {
      // Kurulum hizmeti: abonelik/fatura kaydı oluşturulmaz; operatör için destek talebi açılır.
      const transactionId = String(data?.id || "").trim();
      const currencyCode = String(data?.currency_code || data?.details?.totals?.currency_code || "USD").toUpperCase();
      const total = amountFromLowestDenomination(data?.details?.totals?.grand_total ?? data?.details?.totals?.total ?? 0, currencyCode);
      if (!custom.userId) {
        return { handled: false, ignored: true, reason: "setup-user-missing", eventId, eventType };
      }
      if (onSetupPaid) {
        await onSetupPaid({ userId: custom.userId, packageId: custom.packageId, transactionId, total, currencyCode, sandbox: isSandbox });
      }
      return { handled: true, eventId, eventType, setup: custom.packageId };
    }

    if (eventType === "transaction.completed") {
      const transactionId = String(data?.id || "").trim();
      const customerId = String(data?.customer_id || "").trim();
      const subscriptionId = typeof data?.subscription_id === "string" && data.subscription_id.trim()
        ? data.subscription_id.trim()
        : null;
      const firstItem = Array.isArray(data?.items) ? data.items[0] : null;
      const paid = await resolvePaidItem(firstItem, custom.billingCycle, { env, db });
      const { priceId, productId, billingCycle, planId: planHint } = paid;
      const invoiceId = await payableInvoiceId(custom, paid, logger);
      const currencyCode = String(data?.currency_code || data?.details?.totals?.currency_code || "USD").toUpperCase();
      const totals = data?.details?.totals ?? {};
      const preDiscountSubtotal = amountFromLowestDenomination(totals.subtotal ?? totals.grand_total ?? 0, currencyCode);
      const discountAmount = amountFromLowestDenomination(totals.discount ?? 0, currencyCode);
      const tax = amountFromLowestDenomination(totals.tax ?? 0, currencyCode);
      const total = amountFromLowestDenomination(totals.grand_total ?? totals.total ?? 0, currencyCode);
      const subtotal = Math.max(0, Math.round((total - tax) * 100) / 100);
      const discountId = typeof data?.discount_id === "string" && data.discount_id.trim() ? data.discount_id.trim() : null;
      const adminTestDiscountId = await resolveAdminTestDiscountId({ env, db });

      let discountPercent = null;
      let discountCode = null;
      if (total <= 0) {
        discountPercent = 100;
      } else if (discountId) {
        const dObj = isPaddleConfigured(env) ? await getDiscount(discountId, { env }).catch(() => null) : null;
        if (dObj?.type === "percentage" && Number.isFinite(Number(dObj.amount))) {
          discountPercent = Math.min(100, Math.max(0, Number(dObj.amount)));
        }
        // Kurucu indirimi kodsuzdur (otomatik uygulanır); kupon kodları Paddle indirim nesnesinin `code` alanındadır.
        discountCode = String(dObj?.code ?? "").trim().slice(0, 64) || null;
      }
      if (discountPercent == null && preDiscountSubtotal > 0 && discountAmount > 0) {
        discountPercent = Math.min(100, Math.round((discountAmount / preDiscountSubtotal) * 10000) / 100);
      }

      const isFreeDiscount = total <= 0 || (Boolean(adminTestDiscountId) && discountId === adminTestDiscountId);

      const [outcome] = await db`
        SELECT * FROM paddle_record_transaction_completed(
          ${transactionId},
          ${customerId},
          ${custom.userId}::uuid,
          ${subscriptionId},
          ${invoiceId}::uuid,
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
          ${custom.label},
          ${isSandbox},
          ${discountId},
          ${discountAmount},
          ${discountPercent},
          ${isFreeDiscount}
        )
      `;
      invalidatePaddleFounderCache();
      // Faturada gösterilecek indirim bilgisi (kod / yüzde / tür). Tutarlar zaten kayıtlıdır; yalnız etiket verisi yazılır, hata ödemeyi bozmaz.
      if (outcome?.invoice_id && (discountAmount > 0 || discountId || isFreeDiscount)) {
        try {
          const founderId = discountId ? await resolveFounderDiscountId({ env, db }).catch(() => null) : null;
          const kind = isFreeDiscount ? "FREE" : discountId && discountId === founderId ? "FOUNDER" : discountCode ? "CODE" : null;
          await db`SELECT invoice_set_discount_meta(${outcome.invoice_id}::uuid, ${kind}, ${discountCode}, ${discountPercent}, ${discountAmount})`;
        } catch (err) {
          logger.warn(`[paddle] fatura indirim bilgisi yazılamadı: ${err?.message ?? err}`);
        }
      }
      // Paddle gerçektir: komisyon, net kazanç ve fatura numarası işlem kaydına yazılır. Hata ödemeyi bozmaz;
      // günlük senkron eksiği tamamlar.
      await recordPaddleTransaction(data, { db, isSandbox }).catch((err) => {
        logger.warn(`[paddle] işlem kaydı yazılamadı: ${err?.message ?? err}`);
      });
      if (
        !isSandbox
        && outcome?.newly_paid
        && outcome?.user_id
        && !invoiceId
        && total > 0
        && !isFreeDiscount
        && (discountPercent == null || discountPercent < 100)
      ) {
        await db`SELECT claim_founder_discount(${outcome.user_id}::uuid)`.catch(() => {});
      }
      if (outcome?.newly_paid && outcome?.user_id && onPaymentCompleted) {
        try { await onPaymentCompleted({ ...outcome, transactionId }); } catch (err) {
          logger.warn(`[paddle] ödeme sonrası bildirim/ölçüm hatası: ${err?.message ?? err}`);
        }
      }
      return { handled: true, eventId, eventType, outcome };
    }

    if (eventType === "adjustment.created" || eventType === "adjustment.updated") {
      // Paddle iadeyi onayladığında fatura burada kapanır; hata olursa olay yeniden denensin diye dışarı fırlar.
      const result = await recordPaddleAdjustment(data, { db, isSandbox });
      return { handled: true, eventId, eventType, outcome: result };
    }

    return { handled: false, ignored: true, eventId, eventType };
  } catch (error) {
    // Geçici/işlenemeyen hatalarda event kilidini bırak ki Paddle yeniden denediğinde işlenebilsin.
    await db`SELECT paddle_release_webhook_event(${eventId})`.catch(() => {});
    throw error;
  }
}

const PDF_RETRY_DELAY_MS = 1500;

/**
 * Paddle üzerinden ilk veya yenileme ödemesi onaylandığında müşteriye
 * "Ödemeniz alındı" e-postası ve mümkünse resmi Paddle PDF faturasını gönderir.
 */
export async function notifyPaddlePaymentCompleted(
  { userId, invoiceId, transactionId } = {},
  {
    env = process.env,
    findInv = findInvoice,
    getPdf = getTransactionInvoicePdf,
    sendMail = sendPaymentMail,
    loadRecipient = async (uid) => {
      const [row] = await withUser(uid, (tx) => tx`SELECT email, preferred_language FROM users WHERE id = ${uid}`);
      return row ?? null;
    },
    retryDelayMs = PDF_RETRY_DELAY_MS,
    logger = console,
  } = {},
) {
  if (!userId || !invoiceId) return { delivered: false, reason: "missing-ids" };
  const [invoice, recipient] = await Promise.all([
    findInv(userId, invoiceId),
    loadRecipient(userId),
  ]);
  if (!invoice || !recipient?.email) {
    return { delivered: false, reason: !invoice ? "invoice-not-found" : "recipient-not-found" };
  }

  let pdf = transactionId ? await getPdf(transactionId, { env }) : null;
  if (!pdf && transactionId && retryDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    pdf = await getPdf(transactionId, { env });
  }

  const attachments = pdf
    ? [{ filename: pdf.filename, content: pdf.content, contentType: pdf.contentType || "application/pdf" }]
    : undefined;

  const result = await sendMail({
    to: recipient.email,
    invoice,
    lang: recipient.preferred_language || "tr",
    ...(attachments ? { attachments } : {}),
  });
  logger.log(
    `[paddle] ödeme onay e-postası → ${recipient.email} · fatura ${invoice.number}${pdf ? ` · PDF ekli (${pdf.filename})` : " · PDF olmadan"}`,
  );
  return { ...result, invoiceNumber: invoice.number, hasPdf: Boolean(pdf) };
}

export { PaddleError, PaddleWebhookAuthError };

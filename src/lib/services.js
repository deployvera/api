import {recordLegalAcceptance} from "./legal-acceptance.js";
import { deploymentNetworkMetadata } from "./service-network.js";
import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { BILLING_CURRENCIES, currencyForCountry } from "./billing-region.js";
import { internalMode } from "./internal-mode.js";
import { planCatalogCache } from "./plan-catalog-cache.js";

/**
 * Ürün kataloğu ve abonelikler.
 *
 * Fiyatlandırmanın kuralı: tutar HER ZAMAN veritabanından okunur. Panel
 * yalnızca "hangi paket, hangi dönem" bilgisini gönderir. İstemciden gelen
 * bir fiyata güvenmek, tarayıcı konsolundan bedava hizmet almak demek olurdu.
 */

const CYCLES = new Set(["MONTHLY", "YEARLY"]);

/** Katalog yıllık fiyatı aylık eşdeğer tutar; fatura dönem toplamını ister. */
export function priceForBillingCycle(plan, cycle, currency = "TRY") {
  if (!BILLING_CURRENCIES.has(currency)) throw new OrderError("INVALID_CURRENCY", "Unsupported currency");
  const suffix = currency === "TRY" ? "" : "_" + currency.toLowerCase();
  const monthly = plan["monthly_price" + suffix];
  const yearly = plan["yearly_price" + suffix];
  const yearlyTotal = plan["yearly_total" + suffix];
  if (monthly == null || yearly == null || !Number.isFinite(Number(monthly)) || !Number.isFinite(Number(yearly))) throw new OrderError("PLAN_CURRENCY_UNAVAILABLE", "Bu para birimi için fiyat henüz belirlenmedi");
  if (cycle === "YEARLY") {
    if (yearlyTotal != null && Number.isFinite(Number(yearlyTotal))) {
      return Math.round(Number(yearlyTotal) * 100) / 100;
    }
    return Math.round(Number(yearly) * 12 * 100) / 100;
  }
  return Math.round(Number(monthly) * 100) / 100;
}

export function listPlans({ category = null, includeUnavailable = false, currency = "TRY" } = {}) {
  if (!BILLING_CURRENCIES.has(currency)) throw new OrderError("INVALID_CURRENCY", "Unsupported currency");
  // Herkese açık vitrin okuması: 30 sn önbellek, yönetici paket yazısında anında düşer (bkz. plan-catalog-cache.js).
  return planCatalogCache.get(`${category ?? ""}|${includeUnavailable ? 1 : 0}|${currency}`, () => queryPlans({ category, includeUnavailable, currency }));
}

function queryPlans({ category, includeUnavailable, currency }) {
  return sql`
    SELECT id, category, kind, name,
           CASE WHEN ${currency}='USD' THEN monthly_price_usd WHEN ${currency}='EUR' THEN monthly_price_eur ELSE monthly_price END AS monthly_price,
           CASE WHEN ${currency}='USD' THEN yearly_price_usd WHEN ${currency}='EUR' THEN yearly_price_eur ELSE yearly_price END AS yearly_price,
           CASE WHEN ${currency}='USD' THEN yearly_total_usd WHEN ${currency}='EUR' THEN yearly_total_eur ELSE yearly_total END AS yearly_total,
           ${currency}::text AS currency,
           cpu_limit, memory_mb, disk_gb, app_quota, active, trial_days,
           paddle_product_id, paddle_monthly_price_id, paddle_yearly_price_id
    FROM plans
    WHERE (${includeUnavailable} OR active = true)
      AND (${category}::text IS NULL OR category = ${category})
      AND (${currency} <> 'USD' OR (monthly_price_usd IS NOT NULL AND yearly_price_usd IS NOT NULL))
      AND (${currency} <> 'EUR' OR (monthly_price_eur IS NOT NULL AND yearly_price_eur IS NOT NULL))
    ORDER BY sort_order
  `;
}

export async function founderOfferStatus() {
  const [status] = await sql`SELECT * FROM founder_offer_status()`;
  return status;
}

export async function findPlan(planId) {
  const [plan] = await sql`
    SELECT * FROM plans WHERE id = ${planId} AND active = true
  `;
  return plan;
}

/** Kullanıcının hizmetleri. RLS sınırladığı için `WHERE user_id` yok. */
export function listServices(userId) {
  return withUser(userId, (tx) => tx`
    SELECT s.*, (s.user_id <> ${userId}::uuid) AS shared_access, EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS payment_overdue, p.name AS plan_name, p.category AS plan_category, p.kind AS plan_kind,
           (SELECT ps.scheduled_change_at FROM paddle_subscriptions ps WHERE ps.service_id = s.id AND ps.scheduled_change_action = 'cancel') AS cancel_scheduled_at,
           (SELECT count(*) FROM deployments d WHERE d.service_id = s.id AND NOT d.adopted) AS deployment_count
    FROM services s
    JOIN plans p ON p.id = s.plan_id
    -- Kaynakları silinmiş/kalıcı kapatılmış abonelikler ticari ve denetim
    -- kayıtlarında kalır; müşteri panelindeki aktif hizmet listesine dönmez.
    WHERE s.status <> 'TERMINATED'
    ORDER BY s.created_at DESC
  `);
}

export async function findService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT s.*, EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS payment_overdue, p.name AS plan_name, p.category AS plan_category, p.kind AS plan_kind,
           (SELECT ps.scheduled_change_at FROM paddle_subscriptions ps WHERE ps.service_id = s.id AND ps.scheduled_change_action = 'cancel') AS cancel_scheduled_at
    FROM services s
    JOIN plans p ON p.id = s.plan_id
    WHERE s.id = ${serviceId} AND s.status <> 'TERMINATED'
  `);
  return rows[0];
}

/** Şirket içi kurulumda fatura üretmeden, 10 uygulama kotasıyla proje açar. */
export async function createInternalProject(userId, { planId, label }) {
  if (!internalMode()) throw new OrderError("INTERNAL_PROJECTS_DISABLED", "Kurum içi proje oluşturma kapalı");
  const projectLabel = String(label || "").trim();
  if (projectLabel.length < 2 || projectLabel.length > 120) {
    throw new OrderError("INVALID_PROJECT_LABEL", "Proje adı 2-120 karakter olmalı");
  }
  // Workspacede "ücretsiz paket" kavramı yoktur; ücretli özellik kapıları (Starter+) hiçbir projede devreye girmesin.
  if (planId === "container-free") throw new OrderError("PLAN_NOT_FOUND", "Kaynak profili bulunamadı");
  const plan = await findPlan(planId);
  if (!plan) throw new OrderError("PLAN_NOT_FOUND", "Kaynak profili bulunamadı");
  const [{ country }] = await withUser(userId, (tx) => tx`SELECT country FROM users`);
  const currency = currencyForCountry(country);
  const [project] = await withUser(userId, (tx) => tx`
    INSERT INTO services (
      user_id, plan_id, label, status, billing_cycle, unit_price, currency,
      cpu_limit, memory_mb, disk_gb, app_quota, discount_percent,
      is_complimentary_grant, started_at, period_ends_at
    ) VALUES (
      ${userId}, ${plan.id}, ${projectLabel}, 'ACTIVE', 'MONTHLY', 0, ${currency},
      ${plan.cpu_limit}, ${plan.memory_mb}, ${plan.disk_gb}, 10, 100,
      true, NOW(), NULL
    ) RETURNING *
  `);
  return project;
}

/** Dönem sonu: aylık abonelik bir ay, yıllık bir yıl sonra yenilenir. */
function periodEnd(cycle, from = new Date()) {
  const end = new Date(from);
  if (cycle === "YEARLY") end.setFullYear(end.getFullYear() + 1);
  else end.setMonth(end.getMonth() + 1);
  return end;
}

export class OrderError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.code = code;
    // OPEN_ORDER_EXISTS: ödemesi bekleyen mevcut siparişin özeti (panel ödeme ekranına yönlendirir).
    if (details) this.details = details;
  }
}

/**
 * Sipariş oluşturur. Fiyat ve kaynak limitleri plandan kopyalanır: plan
 * sonradan zamlanırsa ya da limitleri değişirse bu abonelik etkilenmez.
 */
export async function createService(
  userId,
  { planId, billingCycle = "MONTHLY", label = null, complimentary = false, legalAcceptance = null, currency: requestedCurrency = null },
) {
  // Ücretsiz hizmette tutar sıfır; fatura yine kesiliyor ki kayıt kalsın.
  if (planId === "container-free") throw new OrderError("FREE_PLAN_ENDPOINT_REQUIRED", "Ücretsiz paket tek hesaplık etkinleştirme yolunu kullanmalıdır");
  const cycle = String(billingCycle).toUpperCase();
  if (!CYCLES.has(cycle)) {
    throw new OrderError("INVALID_CYCLE", "billingCycle MONTHLY ya da YEARLY olmalı");
  }

  const plan = await findPlan(planId);
  if (!plan) throw new OrderError("PLAN_NOT_FOUND", "Plan bulunamadı");

  // `complimentary` bir HTTP alanı değil fakat bu fonksiyon ileride başka bir
  // route/job tarafından çağrılırsa boolean'a güvenmek bedava hizmet açabilir.
  // Ücretsizliği tam kullanım noktasında veritabanındaki güncel rol belirler.
  if (complimentary) {
    const [{ auth_user_role: role }] = await sql`SELECT auth_user_role(${userId})`;
    if (role !== "admin") {
      throw new OrderError("COMPLIMENTARY_FORBIDDEN", "Ücretsiz hizmet yalnızca yönetici hesabına açıktır");
    }
  }

  // `yearly_price` katalogda yıllık taahhüdün AYLIK eşdeğeridir. Hizmet ve
  // fatura satırında ise dönemin tamamı tutulur; aksi hâlde yıllık sipariş
  // yanlışlıkla yalnızca tek aylık tutarla açılır.
  const [{ country }] = await withUser(userId, (tx) => tx`SELECT country FROM users`);
  const currency = requestedCurrency ?? currencyForCountry(country);
  const baseUnitPrice = priceForBillingCycle(plan, cycle, currency);
  const now = new Date();

  /*
   * Ücretsiz yönetici hizmeti de seçilen paketin CPU/RAM/disk tavanını
   * taşır. NULL bırakmak arayüzde kaynakları gizlediği gibi Docker'da
   * limitsiz tüketim anlamına geliyordu. Yöneticiye özel yüksek dağıtım
   * adedi korunur; tek bir dağıtımın makineyi tüketmesine izin verilmez.
   */
  const cpuLimit = plan.cpu_limit;
  const memoryMb = plan.memory_mb;
  const diskGb = plan.disk_gb;
  const appQuota = complimentary ? 999999 : plan.app_quota;

  /*
   * Hizmet HER ZAMAN PENDING açılıyor; faturası ödendiğinde ACTIVE oluyor
   * (bkz. invoice_mark_paid). Ücretsiz hizmetler de bunun dışında değil —
   * onlara ₺0 fatura kesilip hemen ödenmiş sayılıyor. Tek aktivasyon yolu
   * olması önemli: daha önce ayrı bir "otomatik etkinleştir" bayrağı vardı
   * ve ödeme kapalıyken bile hizmet açılıyordu.
   */
  const active = false;

  const rows = await withUser(userId, async (tx) => {
    // Art arda sipariş: ödenmemiş bir ilk siparişi varsa yenisi açılmaz, mevcut faturaya yönlendirilir.
    // Kullanıcı başına kilit, eşzamanlı iki isteğin ikisini de geçirmesini önler. Yönetici (ücretsiz) hizmeti muaf.
    if (!complimentary) {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"open-order:" + userId}))`;
      const [open] = await tx`
        SELECT s.id AS service_id, s.plan_id, s.billing_cycle, i.id AS invoice_id, i.number AS invoice_number
        FROM services s LEFT JOIN invoices i ON i.service_id = s.id AND i.status = 'UNPAID' AND i.billing_kind = 'INITIAL' AND i.total > 0
        WHERE s.status = 'PENDING' AND NOT s.is_trial
          AND (i.id IS NOT NULL OR s.created_at > NOW() - INTERVAL '2 minutes') -- faturası henüz kesilmemiş yeni sipariş de sayılır (eşzamanlı istek)
        ORDER BY s.created_at DESC LIMIT 1`;
      if (open) {
        throw new OrderError("OPEN_ORDER_EXISTS", "Ödemesi bekleyen bir siparişiniz var; önce onu ödeyin ya da iptal edin", {
          serviceId: open.service_id,
          planId: open.plan_id,
          billingCycle: open.billing_cycle,
          invoiceId: open.invoice_id,
          invoiceNumber: open.invoice_number,
        });
      }
    }
    const discountPercent = complimentary
      ? 0
      : Number((await tx`SELECT claim_founder_discount(${userId}) AS percent`)[0]?.percent ?? 0);
    const unitPrice = complimentary
      ? 0
      : Math.round(baseUnitPrice * (1 - discountPercent / 100) * 100) / 100;

    const created = await tx`
      INSERT INTO services (
        user_id, plan_id, label, status, billing_cycle, unit_price, currency,
        cpu_limit, memory_mb, disk_gb, app_quota, discount_percent,
        started_at, period_ends_at
      )
      VALUES (
        ${userId}, ${plan.id}, ${label}, ${active ? "ACTIVE" : "PENDING"}, ${cycle},
        ${unitPrice}, ${currency}, ${cpuLimit}, ${memoryMb},
        ${diskGb}, ${appQuota}, ${discountPercent},
        ${active ? now : null}, ${active ? periodEnd(cycle, now) : null}
      )
      RETURNING *
    `;
    await recordLegalAcceptance(tx,userId,"SERVICE_PAID",legalAcceptance,created[0].id,{planId,billingCycle:cycle,unitPrice,currency});
    return created;
  });

  return rows[0];
}

/** Dönem sonunda kapanmak üzere iptal. Kaynaklar hemen silinmez. */
export async function cancelService(userId, serviceId, expectedStatus = null) {
  const rows = await withUser(userId, (tx) => tx`
    UPDATE services
    SET status = 'CANCELLED', cancelled_at = NOW(), updated_at = NOW()
    WHERE id = ${serviceId} AND status IN ('PENDING', 'PROVISIONING', 'ACTIVE', 'SUSPENDED')
      AND (${expectedStatus}::text IS NULL OR status::text=${expectedStatus})
    RETURNING *
  `);
  return rows[0];
}

/** Müşterinin hizmete verdiği ad. Boş değer adı kaldırır (null). */
export async function renameService(userId, serviceId, label) {
  const normalized = label == null ? "" : String(label).trim();
  if (normalized.length > 60) {
    throw new OrderError("INVALID_SERVICE_LABEL", "Hizmet adı en fazla 60 karakter olabilir");
  }
  const rows = await withUser(userId, (tx) => tx`
    UPDATE services
    SET label = ${normalized || null}, updated_at = NOW()
    WHERE id = ${serviceId} AND status <> 'TERMINATED'
    RETURNING id
  `);
  if (!rows[0]) return null;
  return findService(userId, serviceId);
}

/** Kaynaklar silindikten sonra ticari kaydı koruyarak hizmeti kapatır. */
export async function terminateService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    UPDATE services
    SET status = 'TERMINATED', cancelled_at = COALESCE(cancelled_at, NOW()),
        period_ends_at = NULL, updated_at = NOW()
    WHERE id = ${serviceId} AND status = 'CANCELLED'
    RETURNING *
  `);
  return rows[0];
}

/** Bir hizmete bağlı dağıtımlar; hizmet durumu panelin eylem kilidi için eklenir. */
export async function listDeployments(userId, serviceId = null) {
  const rows = await withUser(userId, (tx) =>
    serviceId
      ? tx`
        SELECT d.*, s.status AS service_status, s.is_trial AS service_is_trial, EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS service_payment_overdue
        FROM deployments d JOIN services s ON s.id = d.service_id
        WHERE d.service_id = ${serviceId} ORDER BY d.created_at DESC
      `
      : tx`
        SELECT d.*, s.status AS service_status, s.is_trial AS service_is_trial, EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS service_payment_overdue
        FROM deployments d JOIN services s ON s.id = d.service_id
        ORDER BY d.created_at DESC
      `,
  );
  return rows.map(deploymentNetworkMetadata);
}

export async function createFreeService(userId, label = null, legalAcceptance = null) {
 return withUser(userId,async tx=>{
  const [service]=await tx`SELECT * FROM public_free_service_create(${label})`;
  await recordLegalAcceptance(tx,userId,"SERVICE_FREE",legalAcceptance,service.id,{planId:service.plan_id,unitPrice:0});
  return service;
 });
}

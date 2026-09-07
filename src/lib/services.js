import sql from "../config/db.js";
import { withUser } from "./db-context.js";

/**
 * Ürün kataloğu ve abonelikler.
 *
 * Fiyatlandırmanın kuralı: tutar HER ZAMAN veritabanından okunur. Panel
 * yalnızca "hangi paket, hangi dönem" bilgisini gönderir. İstemciden gelen
 * bir fiyata güvenmek, tarayıcı konsolundan bedava hizmet almak demek olurdu.
 */

const CYCLES = new Set(["MONTHLY", "YEARLY"]);

  return sql`
    FROM plans
    ORDER BY sort_order
  `;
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
    FROM services s
    JOIN plans p ON p.id = s.plan_id
    ORDER BY s.created_at DESC
  `);
}

export async function findService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    FROM services s
    JOIN plans p ON p.id = s.plan_id
  `);
  return rows[0];
}

/** Dönem sonu: aylık abonelik bir ay, yıllık bir yıl sonra yenilenir. */
function periodEnd(cycle, from = new Date()) {
  const end = new Date(from);
  if (cycle === "YEARLY") end.setFullYear(end.getFullYear() + 1);
  else end.setMonth(end.getMonth() + 1);
  return end;
}

export class OrderError extends Error {
    super(message);
    this.code = code;
  }
}

/**
 * Sipariş oluşturur. Fiyat ve kaynak limitleri plandan kopyalanır: plan
 * sonradan zamlanırsa ya da limitleri değişirse bu abonelik etkilenmez.
 */
export async function createService(
  userId,
) {
  // Ücretsiz hizmette tutar sıfır; fatura yine kesiliyor ki kayıt kalsın.
  const cycle = String(billingCycle).toUpperCase();
  if (!CYCLES.has(cycle)) {
    throw new OrderError("INVALID_CYCLE", "billingCycle MONTHLY ya da YEARLY olmalı");
  }

  const plan = await findPlan(planId);
  if (!plan) throw new OrderError("PLAN_NOT_FOUND", "Plan bulunamadı");

  const now = new Date();

  /*
   */
  const appQuota = complimentary ? 999999 : plan.app_quota;

  /*
   * Hizmet HER ZAMAN PENDING açılıyor; faturası ödendiğinde ACTIVE oluyor
   * (bkz. invoice_mark_paid). Ücretsiz hizmetler de bunun dışında değil —
   * onlara ₺0 fatura kesilip hemen ödenmiş sayılıyor. Tek aktivasyon yolu
   * olması önemli: daha önce ayrı bir "otomatik etkinleştir" bayrağı vardı
   * ve ödeme kapalıyken bile hizmet açılıyordu.
   */
  const active = false;


  return rows[0];
}

/** Dönem sonunda kapanmak üzere iptal. Kaynaklar hemen silinmez. */
  const rows = await withUser(userId, (tx) => tx`
    UPDATE services
    SET status = 'CANCELLED', cancelled_at = NOW(), updated_at = NOW()
    RETURNING *
  `);
  return rows[0];
}

    serviceId
  );
}

import { withUser } from "./db-context.js";
import { findPlan } from "./services.js";
import { currencyForCountry } from "./billing-region.js";

// DB'deki trial_days katalog sunumu için kullanılır; bu sabit, bir yönetici
// yanlışlıkla başka plana süre yazsa bile API'nin deneme açmamasını sağlar.
export const TRIAL_PLAN_ID = "container-basic";

/**
 * 14 günlük ücretsiz deneme.
 *
 *
 *   1) bilinen geçici ("temp mail") alan adları reddedilir,
 *   2) e-posta; Gmail nokta/"+etiket" varyasyonları ve genel "+etiket"
 *      ekleri AYNI kimlik sayılacak şekilde kanonikleştirilir,
 *   3) kanonik e-posta VE kullanıcı kimliği `trial_claims` tablosunda
 *      KALICI işaretlenir (bkz. db/030_trial_period.sql) — hesap silinse
 *      ya da e-posta değiştirilse bile ikinci hak doğmaz.
 *
 * Deneme hizmeti doğrudan ACTIVE açılır, fatura kesilmez: gerçek fatura
 * dönem sonu yaklaşınca normal yenileme döngüsünden otomatik çıkar (bkz.
 * lib/billing-cron.js renewDueServices) ve o fatura ödenmezse aynı döngü
 * hizmeti askıya alır (bkz. suspendExpiredTrials).
 */

export class TrialError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * E-postayı deneme hakkı açısından "aynı kimlik" sayılacak kanonik hâline
 * indirger. Gmail dışında nokta anlamlı olabildiği için yalnız Gmail'de
 * atılıyor; "+etiket" eki ise tüm sağlayıcılarda görmezden geliniyor.
 */
export function canonicalizeEmail(rawEmail) {
  const value = String(rawEmail || "").trim().toLowerCase();
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) return value;

  let local = value.slice(0, at);
  let domain = value.slice(at + 1);

  const plusIndex = local.indexOf("+");
  if (plusIndex >= 0) local = local.slice(0, plusIndex);

  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");

  return `${local}@${domain}`;
}

/** Alt alan adlarını da (mail.tempinbox.com gibi) yakalar. */
export function isDisposableEmail(rawEmail) {
  const value = String(rawEmail || "").trim().toLowerCase();
  const domain = value.slice(value.lastIndexOf("@") + 1);
  if (!domain) return false;
}

/**
 * Deneme hizmeti açar.
 *
 * Sıra bilinçli: önce hakkı rezerve ediyoruz (trial_claim_reserve), ancak
 * BAŞARILIYSA hizmet satırını yazıyoruz — aynı işlem (withUser → tek
 * transaction) içinde olduğu için rezervasyon başarısızsa/hizmet satırı
 * yazılamazsa ikisi birden geri alınır, yarım bir "hak yandı ama hizmet
 * yok" durumu oluşmaz.
 */
  const plan = await findPlan(planId);
  if (!plan) throw new TrialError("PLAN_NOT_FOUND", "Plan bulunamadı");
  if (plan.id !== TRIAL_PLAN_ID || Number(plan.trial_days) !== 14) {
    throw new TrialError(
      "PLAN_NOT_TRIAL_ELIGIBLE",
    );
  }
  if (isDisposableEmail(userEmail)) {
    throw new TrialError(
      "EMAIL_DISPOSABLE",
      "Geçici/tek kullanımlık e-posta adresleriyle deneme başlatılamaz",
    );
  }

  const canonical = canonicalizeEmail(userEmail);
  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + Number(plan.trial_days) * 24 * 60 * 60 * 1000);

  const rows = await withUser(userId, async (tx) => {
    const [{ country }] = await tx`SELECT country FROM users`;
    const currency = currencyForCountry(country);
    const recurringPrice = currency === "USD" ? plan.monthly_price_usd : plan.monthly_price;
    if (recurringPrice == null) {
      throw new TrialError("PLAN_CURRENCY_UNAVAILABLE", "Bu para birimi için fiyat henüz belirlenmedi");
    }
    `;
      throw new TrialError(
        "TRIAL_ALREADY_USED",
        "Bu hesap ya da e-posta adresi için deneme hakkı daha önce kullanılmış",
      );
    }

    return tx`
      INSERT INTO services (
        user_id, plan_id, label, status, billing_cycle, unit_price, currency,
        cpu_limit, memory_mb, disk_gb, app_quota,
        started_at, period_ends_at, is_trial
      )
      VALUES (
        ${userId}, ${plan.id}, ${label}, 'ACTIVE', 'MONTHLY',
        ${Number(recurringPrice)}, ${currency},
        ${plan.cpu_limit}, ${plan.memory_mb}, ${plan.disk_gb}, ${plan.app_quota},
        ${now}, ${trialEndsAt}, true
      )
      RETURNING *
    `;
  });

  return rows[0];
}

/** Kullanıcının bu hesapla daha önce deneme kullanıp kullanmadığı. */
export async function hasClaimedTrial(userId) {
    SELECT trial_claim_exists_for_user(${userId}) AS trial_claim_exists_for_user
  return Boolean(exists);
}

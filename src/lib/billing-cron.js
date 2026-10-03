import sql from "../config/db.js";
import { invoiceForService, notifyInvoice, notifyOverdue, notifySuspended } from "./invoices.js";
import { stopAllForService } from "./deployments.js";
import { stopAllManagedDatabasesForService } from "./managed-databases.js";
import { withUser } from "./db-context.js";
import { sendComplimentaryExpiryMail } from "./mailer.js";

/**
 * Faturalama döngüsü: yenileme faturaları + vade takibi.
 *
 * Her fonksiyon kendi hatasını yutar ve bir sonraki hizmete geçer — tek
 * bir hizmetteki (örn. Coolify'a ulaşılamayan bir dağıtım) sorun,
 * şekilde tasarlandı (bkz. index.js scheduleBillingCron); elle tetiklemek
 * için de kullanılabilir (bkz. POST /admin/cron/run).
 */

const RENEWAL_LEAD_DAYS = Number(process.env.RENEWAL_LEAD_DAYS || 3);
/**
 * Birden fazla API örneği ya da admin+zamanlayıcı aynı anda döngüyü
 * başlatırsa yalnızca biri çalışır. Advisory lock'u AYNI ayrılmış bağlantı
 * üzerinde açıp kapatıyoruz; havuzdaki başka bağlantıda unlock çağırmak
 * kilidi serbest bırakmazdı.
 */
export async function withBillingCycleLock(work) {
  const connection = await sql.reserve();
  try {
    const [{ acquired }] = await connection`
      SELECT pg_try_advisory_lock(hashtextextended('deployvera:billing-cycle', 0)) AS acquired
    `;
    if (!acquired) return { acquired: false, result: null };

    try {
      return { acquired: true, result: await work() };
    } finally {
      await connection`
        SELECT pg_advisory_unlock(hashtextextended('deployvera:billing-cycle', 0))
      `;
    }
  } finally {
    await connection.release();
  }
}

/** Aktif katalogda olmasa bile ismi lazım — renewal bir satış değil. */
async function planName(planId) {
  const [row] = await sql`SELECT name FROM plans WHERE id = ${planId}`;
  return row?.name?.tr ?? planId;
}

async function renewDueServices() {
  const due = await sql`SELECT * FROM billing_services_due(${RENEWAL_LEAD_DAYS})`;
  let issued = 0;

  for (const service of due) {
    try {
      const name = await planName(service.plan_id);
      // Ücretsiz (admin/complimentary) hizmetin İLK faturası createService'te
      // autoPay:true ile anında ödenmiş sayılıyordu — ama YENİLEME faturası
      // bu yoldan geçmiyor. ₺0 tutarlı bir yenileme faturası ödenmeden
      // müşteriymiş gibi askıya alınır (yaşanan buydu). Tutar zaten sıfırsa
      // otomatik ödemek risksiz: tahsil edilecek gerçek bir bedel yok.
      const invoice = await invoiceForService(service, {
        planName: service.is_trial ? `${name} — deneme süresi sona eriyor` : name,
        periodStart: service.period_ends_at,
        renewal: true,
        autoPay: Number(service.unit_price) === 0 ? true : undefined,
      });
      await notifyInvoice(service.user_email, invoice, { paid: invoice.paid });
      issued += 1;
      console.log(
      );
    } catch (error) {
      console.error(`[billing] yenileme faturası kesilemedi (hizmet ${service.id}): ${error.message}`);
    }
  }
  return issued;
}

async function remindOverdue() {
  const overdue = await sql`SELECT * FROM billing_invoices_overdue_unreminded(24)`;
  let sent = 0;

  for (const row of overdue) {
    try {
      // invoices tablosunda RLS var; kullanıcı bağlamı olmadan okuma
      // sessizce boş döner (hata değil, hiç satır yok gibi görünür).
      const [invoice] = await withUser(
        row.user_id,
      );
      if (!invoice) continue;
      await notifyOverdue(row.user_email, invoice);
      sent += 1;
    } catch (error) {
      console.error(`[billing] hatırlatma gönderilemedi (fatura ${row.id}): ${error.message}`);
    }
  }
  return sent;
}

async function suspendOverdueServices() {
  let suspended = 0;

  for (const row of targets) {
    try {
      await Promise.all([
        stopAllForService(row.user_id, row.id),
        stopAllManagedDatabasesForService(row.user_id, row.id),
      ]);

      const [invoice] = await withUser(
        row.user_id,
        (tx) => tx`SELECT * FROM invoices WHERE id = ${row.invoice_id}`,
      );
      if (invoice) await notifySuspended(row.user_email, invoice);

      suspended += 1;
    } catch (error) {
      console.error(`[billing] askıya alınamadı (hizmet ${row.id}): ${error.message}`);
    }
  }
  return suspended;
}

async function suspendExpiredTrials() {
  let suspended = 0;

  for (const row of targets) {
    try {
      await Promise.all([
        stopAllForService(row.user_id, row.id),
        stopAllManagedDatabasesForService(row.user_id, row.id),
      ]);

      const [invoice] = await withUser(
        row.user_id,
        (tx) => tx`SELECT * FROM invoices WHERE id = ${row.invoice_id}`,
      );

      suspended += 1;
    } catch (error) {
      console.error(`[billing] deneme askıya alınamadı (hizmet ${row.id}): ${error.message}`);
    }
  }
  return suspended;
}

async function suspendExpiredComplimentaryServices() {
  const targets = await sql`SELECT * FROM complimentary_services_expired()`;
  let suspended = 0;
  for (const row of targets) {
    try {
      await sql`SELECT admin_set_service_status(${row.id}, ${"SUSPENDED"})`;
      await Promise.all([
        stopAllForService(row.user_id, row.id),
        stopAllManagedDatabasesForService(row.user_id, row.id),
      ]);
      suspended += 1;
    } catch (error) {
    }
  }
  return suspended;
}

async function remindExpiringComplimentaryServices() {
  const due = await sql`SELECT * FROM complimentary_service_reminders_due()`;
  let sent = 0;
  for (const row of due) {
    try {
        to: row.user_email,
        service: { id: row.id, label: row.label },
        daysRemaining: row.days_remaining,
      });
      await sql`
        INSERT INTO complimentary_service_reminders (service_id, reminder_key)
        VALUES (${row.id}, ${row.reminder_key})
        ON CONFLICT DO NOTHING
      `;
      sent += 1;
    } catch (error) {
      console.error(`[billing] ücretsiz hizmet hatırlatması gönderilemedi (hizmet ${row.id}): ${error.message}`);
    }
  }
  return sent;
}

/** Tek bir döngü: yenile → hatırlat → askıya al (normal + deneme). Sıra
 * bilinçli: önce bugünün faturası kesilir, sonra dünden kalan hatırlatılır,
 * en son ödenmeyenler askıya alınır. */
  const startedAt = Date.now();
  const locked = await withBillingCycleLock(async () => {
    const renewed = await renewDueServices();
    const suspended = await suspendOverdueServices();
    const trialsSuspended = await suspendExpiredTrials();
    const complimentaryReminded = await remindExpiringComplimentaryServices();
    const complimentarySuspended = await suspendExpiredComplimentaryServices();
    const [{ cleanup_stale_unverified_users: staleUsersDeleted }] = await sql`
      SELECT cleanup_stale_unverified_users(NOW() - interval '72 hours')
    `;
    return {
    };
  });
  if (!locked.acquired) {
    const summary = {
      skipped: true, ms: Date.now() - startedAt,
    };
    console.log(`[billing] başka bir döngü çalışıyor, bu tetikleme atlandı`);
    return summary;
  }
  const summary = { ...locked.result, skipped: false, ms: Date.now() - startedAt };
  console.log(`[billing] döngü tamamlandı: ${JSON.stringify(summary)}`);
  return summary;
}

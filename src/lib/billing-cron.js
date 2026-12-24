import sql from "../config/db.js";
import { invoiceForService, notifyInvoice, notifyOverdue, notifySuspended } from "./invoices.js";
import { stopAllForService } from "./deployments.js";
import { stopAllManagedDatabasesForService } from "./managed-databases.js";
import { withUser } from "./db-context.js";
import { priceForBillingCycle } from "./services.js";
import { sendComplimentaryExpiryMail } from "./mailer.js";
import { maskRecipient } from "./email-outbox.js";
import { processPaidDomainRegistrations } from "./domain-registrations.js";
import { internalMode } from "./internal-mode.js";
import { deliverOwnerBillingEvents, deliverRecoveryMails } from "./billing-notices.js";

/**
 * Faturalama döngüsü: yenileme faturaları + vade takibi.
 *
 * Her fonksiyon kendi hatasını yutar ve bir sonraki hizmete geçer — tek
 * bir hizmetteki (örn. Coolify'a ulaşılamayan bir dağıtım) sorun,
 * o günkü tüm döngüyü durdurmamalı. Döngü dakikada bir çalışacak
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

async function expireInitialOrders() {
  const expired = await sql`SELECT * FROM billing_expire_initial_orders()`;
  for (const row of expired) {
    await Promise.all([stopAllForService(row.user_id, row.id), stopAllManagedDatabasesForService(row.user_id, row.id)]);
  }
  return expired.length;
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
      // bırakılırsa vade sonunda hizmet, gerçek borcu olan bir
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
        `[billing] yenileme faturası ${invoice.number} · ${maskRecipient(service.user_email)} · ${invoice.paid ? "ödendi" : "bekliyor"}${service.is_trial ? " · deneme" : ""}`,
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
        (tx) => tx`
          SELECT i.*, s.status AS service_status FROM invoices i
          LEFT JOIN services s ON s.id = i.service_id WHERE i.id = ${row.id}`,
      );
      if (!invoice) continue;
      // Hizmet bu turda zaten askıya alındıysa "vade geçti" e-postası, aynı anda giden "askıya alındı" e-postasının ikizi olurdu:
      // tek e-posta (askıya alma) yeterli; hatırlatma kapatılır, yenileme öncesi uyarı rolünü billing-notices.js "RENEWAL_HELPER" üstlenir.
      if (invoice.service_status === "SUSPENDED") {
        await sql`SELECT billing_mark_overdue_reminded(${row.id})`;
        continue;
      }
      await notifyOverdue(row.user_email, invoice);
      await sql`SELECT billing_mark_overdue_reminded(${row.id})`;
      sent += 1;
      console.log(`[billing] vade hatırlatması ${invoice.number} · ${maskRecipient(row.user_email)}`);
    } catch (error) {
      console.error(`[billing] hatırlatma gönderilemedi (fatura ${row.id}): ${error.message}`);
    }
  }
  return sent;
}

async function suspendOverdueServices() {
  const targets = await sql`SELECT * FROM billing_services_to_suspend(0)`;
  let suspended = 0;

  for (const row of targets) {
    try {
      const [{ changed }] = await sql`SELECT billing_suspend_invoice(${row.invoice_id}) AS changed`;
      if (!changed) continue;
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
      console.log(`[billing] hizmet askıya alındı (ödeme gecikmesi) · ${maskRecipient(row.user_email)} · fatura ${row.invoice_number}`);
    } catch (error) {
      console.error(`[billing] askıya alınamadı (hizmet ${row.id}): ${error.message}`);
    }
  }
  return suspended;
}

/** Deneme yenilemelerinde de due_at dönem bitişi + 24 saattir. */
async function suspendExpiredTrials() {
  const targets = await sql`SELECT * FROM trial_services_to_suspend(0)`;
  let suspended = 0;

  for (const row of targets) {
    try {
      const [{ changed }] = await sql`SELECT billing_suspend_invoice(${row.invoice_id}) AS changed`;
      if (!changed) continue;
      await Promise.all([
        stopAllForService(row.user_id, row.id),
        stopAllManagedDatabasesForService(row.user_id, row.id),
      ]);

      const [invoice] = await withUser(
        row.user_id,
        (tx) => tx`SELECT * FROM invoices WHERE id = ${row.invoice_id}`,
      );
      if (invoice) await notifySuspended(row.user_email, invoice, { trial: true });

      suspended += 1;
      console.log(`[billing] deneme süresi doldu, hizmet askıya alındı · ${maskRecipient(row.user_email)} · fatura ${row.invoice_number}`);
    } catch (error) {
      console.error(`[billing] deneme askıya alınamadı (hizmet ${row.id}): ${error.message}`);
    }
  }
  return suspended;
}

/**
 * Süresi biten (doğal ya da geri alınmış) yönetici bağışını liste fiyatlı ücretli aboneliğe çevirir ve ilk faturayı keser.
 * Tahsilat otomatik değildir (autoPay: false): müşteri faturayı ödeme sayfasından öder; ödemezse mevcut
 * vade hatırlatması → askıya alma akışı işler. Fatura kesilemezse hizmet artık bağış sayılmadığı için billing_services_due
 * sonraki turda normal yenileme faturasını keser.
 */
async function convertExpiredComplimentaryServices() {
  const targets = await sql`SELECT * FROM complimentary_services_to_convert()`;
  let converted = 0;
  for (const row of targets) {
    try {
      // Plan pasif olsa da katalog fiyatı geçerli: planName de aynı şekilde pasif planı okur.
      const [plan] = await sql`SELECT * FROM plans WHERE id = ${row.plan_id}`;
      const price = plan ? priceForBillingCycle(plan, row.billing_cycle, row.currency ?? "TRY") : NaN;
      if (!Number.isFinite(price) || price <= 0) {
        console.error(`[billing] ücretsiz hizmet çevrilemedi, katalog fiyatı yok (hizmet ${row.id})`);
        continue;
      }
      const [service] = await sql`SELECT * FROM complimentary_service_convert(${row.id}, ${price})`;
      if (!service) continue;
      converted += 1;
      const invoice = await invoiceForService(service, {
        planName: plan.name?.tr ?? service.plan_id,
        periodStart: service.period_ends_at,
        renewal: true,
        autoPay: false,
      });
      await notifyInvoice(row.user_email, invoice, { paid: false });
      console.log(`[billing] ücretsiz dönem bitti, ücretli aboneliğe geçti · ${maskRecipient(row.user_email)} · fatura ${invoice.number}`);
    } catch (error) {
      console.error(`[billing] ücretsiz hizmet ücretliye çevrilemedi (hizmet ${row.id}): ${error.message}`);
    }
  }
  return converted;
}

/** Yalnız pilot ortak hizmetleri: süre bitince faturaya dönüşmeden kapatılır (eski davranış). */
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
      console.log(`[billing] pilot hizmet süresi doldu · hizmet ${row.id}`);
    } catch (error) {
      console.error(`[billing] pilot hizmet kapatılamadı (hizmet ${row.id}): ${error.message}`);
    }
  }
  return suspended;
}

async function remindExpiringComplimentaryServices() {
  const due = await sql`SELECT * FROM complimentary_service_reminders_due()`;
  let sent = 0;
  for (const row of due) {
    try {
      const result = await sendComplimentaryExpiryMail({
        to: row.user_email,
        service: { id: row.id, label: row.label },
        daysRemaining: row.days_remaining,
      });
      // Gönderilmediyse (SMTP yok / izin listesi) hatırlatma "yapıldı" yazılmaz; sonraki turda yeniden denenir.
      if (result?.delivered !== true) {
        console.warn(`[billing] ücretsiz hizmet hatırlatması gönderilemedi, tekrar denenecek (hizmet ${row.id})`);
        continue;
      }
      await sql`
        INSERT INTO complimentary_service_reminders (service_id, reminder_key)
        VALUES (${row.id}, ${row.reminder_key})
        ON CONFLICT DO NOTHING
      `;
      sent += 1;
      console.log(`[billing] ücretsiz hizmet hatırlatması ${row.reminder_key} · ${maskRecipient(row.user_email)}`);
    } catch (error) {
      console.error(`[billing] ücretsiz hizmet hatırlatması gönderilemedi (hizmet ${row.id}): ${error.message}`);
    }
  }
  return sent;
}

/** Bildirim aşaması hata verirse faturalama döngüsünün geri kalanını (askıya alma, alan adları…) durdurmaz. */
async function safeStage(label, work) {
  try { return await work(); } catch (error) {
    console.error(`[billing] ${label} başarısız: ${error.message}`);
    return { sent: 0 };
  }
}

/** Tek bir döngü: yenile → hatırlat → askıya al (normal + deneme). Sıra
 * bilinçli: önce bugünün faturası kesilir, sonra dünden kalan hatırlatılır,
 * en son ödenmeyenler askıya alınır. */
export async function runBillingCycle({ internal = internalMode() } = {}) {
  const startedAt = Date.now();
  const locked = await withBillingCycleLock(async () => {
    if (internal) {
      /*
       * Örnek Workspace: hiçbir şey ücretli değildir. Yenileme faturası, ödeme/deneme hatırlatması, vade ya da
       * deneme/bağış süresi dolumu nedeniyle askıya alma ve alan adı kaydı çalışmaz. Süresi dolan GEÇİCİ HESAPLAR
       * ayrı bir görevle (scheduleInternalAccountExpiry) durdurulur; yalnızca bakım işleri burada kalır.
       */
      await sql`SELECT journey_prune_events()`;
      const [{ cleanup_stale_unverified_users: staleUsersDeleted }] = await sql`
        SELECT cleanup_stale_unverified_users(NOW() - interval '72 hours')
      `;
      return {
        cancelled: 0, renewed: 0, reminded: 0, suspended: 0, trialsSuspended: 0,
        complimentaryReminded: 0, complimentaryConverted: 0, complimentarySuspended: 0, staleUsersDeleted, domains: 0,
        ownerNotified: 0, recoveryMailed: 0,
      };
    }
    const cancelled = await expireInitialOrders();
    const renewed = await renewDueServices();
    const suspended = await suspendOverdueServices();
    const trialsSuspended = await suspendExpiredTrials();
    // Retry a provider outage without reopening debt-blocked services.
    const stopTargets = await sql`SELECT * FROM billing_resources_to_stop()`;
    for (const row of stopTargets) {
      await Promise.all([stopAllForService(row.user_id, row.id), stopAllManagedDatabasesForService(row.user_id, row.id)]);
    }
    const reminded = await remindOverdue();
    // Sahibe para hareketi e-postaları (sipariş/ödeme/ödenmedi) ve müşteri kurtarma e-postaları; Internal'da çalışmaz (bu dal zaten internal değil).
    // Askıya alma adımlarından SONRA: bu turda askıya alınan hizmete kurtarma e-postası gitmez.
    const ownerNotified = (await safeStage("sahip bildirimleri", () => deliverOwnerBillingEvents())).sent ?? 0;
    const recoveryMailed = (await safeStage("kurtarma e-postaları", () => deliverRecoveryMails())).sent ?? 0;
    const complimentaryReminded = await remindExpiringComplimentaryServices();
    const complimentaryConverted = await convertExpiredComplimentaryServices();
    const complimentarySuspended = await suspendExpiredComplimentaryServices();
    // Alan adı kayıtları: ödenmişleri kaydeder; hata fırlatmaz.
    const domains = await processPaidDomainRegistrations();
    await sql`SELECT journey_prune_events()`;
    const [{ cleanup_stale_unverified_users: staleUsersDeleted }] = await sql`
      SELECT cleanup_stale_unverified_users(NOW() - interval '72 hours')
    `;
    return {
      cancelled, renewed, reminded, suspended, trialsSuspended,
      complimentaryReminded, complimentaryConverted, complimentarySuspended, staleUsersDeleted, domains,
      ownerNotified, recoveryMailed,
    };
  });
  if (!locked.acquired) {
    const summary = {
      cancelled: 0, renewed: 0, reminded: 0, suspended: 0, trialsSuspended: 0,
      complimentaryReminded: 0, complimentaryConverted: 0, complimentarySuspended: 0, staleUsersDeleted: 0,
      skipped: true, ms: Date.now() - startedAt,
    };
    console.log(`[billing] başka bir döngü çalışıyor, bu tetikleme atlandı`);
    return summary;
  }
  const summary = { ...locked.result, skipped: false, ms: Date.now() - startedAt };
  console.log(`[billing] döngü tamamlandı: ${JSON.stringify(summary)}`);
  return summary;
}

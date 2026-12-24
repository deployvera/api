// Gerçek PostgreSQL (db/238): sahibe para hareketi e-postaları (her ödeme yolu, dedupe, idempotency, sandbox, Internal), faturada indirim
// dökümü (DV-2026-0022 sayıları), müşteri kurtarma dizisi (zamanlama, ödenince/iptalde durma, bastırma, tek e-posta/aşama) ve yeniden deneme.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw new Error("Disposable local test database required");
delete env.INTERNAL_MODE;
const { default: sql } = await import("../config/db.js");
const owner = postgres({ host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME, username: env.DB_OWNER_USER ?? env.DB_OWNER, password: env.DB_OWNER_PASSWORD, onnotice: () => {} });
const notices = await import("./billing-notices.js");
const { processPaddleWebhook } = await import("./paddle-billing.js");
const { findInvoice, listInvoices, notifyInvoice } = await import("./invoices.js");
const { runBillingCycle } = await import("./billing-cron.js");
const redis = (await import("../config/redis.js")).default;
const ok = (name) => console.log(`✓ ${name}`);
const tag = crypto.randomUUID().slice(0, 8);
const userIds = [];
const invoiceIds = [];
const hash = (email) => crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
const log = { warn() {}, error() {}, log() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function mkUser({ role = "user", status = "ACTIVE", verified = true, lang = "tr", label = "u" } = {}) {
  const email = `${label}-${tag}-${crypto.randomUUID().slice(0, 4)}@bn-${tag}.dev`;
  const [u] = await owner`INSERT INTO users(email,password,name,role,status,email_verified,preferred_language)
    VALUES(${email},'x',${"Ada Lovelace"},${role},${status},${verified},${lang}) RETURNING id`;
  userIds.push(u.id);
  return { id: u.id, email };
}

async function mkService(userId, { status = "PENDING", renewal = false, trial = false, sandbox = false, provider = "MANUAL", complimentary = false, periodEndsAt = null } = {}) {
  const [s] = await owner`INSERT INTO services(user_id,plan_id,status,billing_cycle,unit_price,cpu_limit,memory_mb,disk_gb,app_quota,started_at,period_ends_at,is_trial,is_sandbox,payment_provider,is_complimentary_grant)
    VALUES(${userId},'container-basic',${status},'MONTHLY',100,3,6144,15,6,${renewal ? new Date(Date.now() - 86400000 * 20) : null},${periodEndsAt},${trial},${sandbox},${provider},${complimentary}) RETURNING *`;
  return s;
}

/** INITIAL (started_at boş) ya da RENEWAL fatura; yaşı dakika olarak geriye çeker (vade = ilk siparişte +48 sa, yenilemede dönem sonu +24 sa). */
async function mkInvoice(service, { ageMinutes = 0, renewal = false, periodStartOffsetHours = -3 } = {}) {
  const start = renewal ? new Date(Date.now() + periodStartOffsetHours * 3600000) : new Date();
  const end = new Date(start); end.setMonth(end.getMonth() + 1);
  const [inv] = await sql`SELECT * FROM invoice_create_for_service(${service.id}, ${"Billing notices test"}, ${100}, ${20}, ${7}, ${start}, ${end})`;
  invoiceIds.push(inv.id);
  if (!renewal && ageMinutes) {
    await owner`UPDATE invoices SET issued_at = now() - make_interval(mins => ${ageMinutes}), due_at = now() - make_interval(mins => ${ageMinutes}) + interval '48 hours' WHERE id = ${inv.id}`;
  }
  return inv;
}

const ageTo = (invoiceId, minutes) => owner`UPDATE invoices SET issued_at = now() - make_interval(mins => ${minutes}), due_at = now() - make_interval(mins => ${minutes}) + interval '48 hours' WHERE id = ${invoiceId}`;

/** Kayıt altına alan sahte gönderici; yalnız bu testin faturalarını sayar (aynı veritabanında başka testlerin satırları olabilir). */
function ownerSink() {
  const calls = [];
  const send = async ({ event, ctx }) => { calls.push({ event, ctx }); return { delivered: true }; };
  return { calls, send, forInvoice: (id, event) => calls.filter((c) => c.ctx.invoice_id === id && (!event || c.event === event)) };
}
async function sweep(sink, extra = {}) {
  for (let i = 0; i < 6; i++) {
    const r = await notices.deliverOwnerBillingEvents({ send: sink.send, limit: 100, logger: log, ...extra });
    if (!r.due) break;
  }
}
function recoverySink() {
  const calls = [];
  const send = async (args) => { calls.push(args); return { delivered: true }; };
  return { calls, send, forInvoice: (id) => calls.filter((c) => c.invoice.id === id).map((c) => c.notice) };
}
const rcfg = (over = {}) => ({ ...notices.billingNoticeConfig({}), minGapMinutes: 0, ...over });
const noticeRow = async (invoiceId, notice) => (await owner`SELECT * FROM billing_notices WHERE dedupe_key = ${`inv:${invoiceId}:${notice}`}`)[0];

try {
  const admin = await mkUser({ role: "admin", label: "adm" });

  // ---------------------------------------------------------------- 1) Sahibe bildirim: sipariş + her ödeme yolu
  {
    const sink = ownerSink();
    const customer = await mkUser({ label: "cust" });
    const svc = await mkService(customer.id);
    const inv = await mkInvoice(svc);
    await sweep(sink);
    assert.equal(sink.forInvoice(inv.id, "OWNER_CREATED").length, 1, "yeni sipariş faturası bildirildi");
    assert.equal(sink.forInvoice(inv.id, "OWNER_CREATED")[0].ctx.email, customer.email);
    assert.equal(sink.forInvoice(inv.id, "OWNER_PAID").length, 0);
    await sweep(sink); await sweep(sink);
    assert.equal(sink.forInvoice(inv.id).length, 1, "tekrar süpürme ikinci e-posta üretmez");

    // Eşzamanlı iki süpürme / kanca: tek e-posta.
    const svc2 = await mkService((await mkUser({ label: "race" })).id);
    const inv2 = await mkInvoice(svc2);
    await Promise.all([sweep(sink), sweep(sink), notices.notifyInvoiceEvent(inv2.id, { send: sink.send, logger: log })]);
    assert.equal(sink.forInvoice(inv2.id, "OWNER_CREATED").length, 1, "eşzamanlı çağrılar tek e-posta");
    ok("owner mail: invoice created once; replays and concurrent sweeps/hooks do not double-send");

    // Yol A: Paddle benzeri doğrudan invoice_mark_paid
    await sql`SELECT invoice_mark_paid(${inv.id}, ${"CARD"}, ${"paddle"}, ${`txn_${tag}`})`;
    // Yol B: yönetici havale onayı (IBAN)
    const ibanSvc = await mkService((await mkUser({ label: "iban" })).id);
    const ibanInv = await mkInvoice(ibanSvc);
    await sql`SELECT * FROM admin_mark_invoice_paid(${admin.id}, ${ibanInv.id}, ${"bank-ref"})`;
    // Yol C: ücretsiz / %100 indirim (yönetici hesabı, ₺0)
    const freeUser = await mkUser({ role: "admin", label: "free" });
    const freeSvc = await mkService(freeUser.id, { complimentary: true });
    const freeInv = await mkInvoice(freeSvc);
    await owner`UPDATE invoices SET subtotal = 0, tax_amount = 0, total = 0, discount_amount = 100, is_free_discount = true, discount_kind = 'FREE', discount_percent = 100 WHERE id = ${freeInv.id}`;
    assert.equal((await sql`SELECT invoice_mark_paid(${freeInv.id}, ${"MANUAL"}, ${"auto"}, ${null}) AS ok`)[0].ok, true);
    // Yol D: iyzico benzeri (gelecekteki sağlayıcı da aynı SQL yolunu kullanır)
    const iyzSvc = await mkService((await mkUser({ label: "iyz" })).id);
    const iyzInv = await mkInvoice(iyzSvc);
    await sql`SELECT invoice_mark_paid(${iyzInv.id}, ${"CREDIT_CARD"}, ${"iyzico"}, ${"ref-1"})`;
    // Yol E: Paddle webhook (kurucu indirimli, DV-2026-0022 sayıları)
    const pdUser = await mkUser({ label: "pd" });
    const pdSvc = await mkService(pdUser.id);
    const pdInv = await mkInvoice(pdSvc);
    const secret = "pdl_ntfset_bn_secret";
    const penv = { PADDLE_ENABLED: "true", PADDLE_ENV: "sandbox", PADDLE_WEBHOOK_SECRET: secret, PADDLE_PRICE_STARTER_MONTHLY_ID: "pri_x" };
    const sign = (raw) => { const ts = Math.floor(Date.now() / 1000); return `ts=${ts};h1=${crypto.createHmac("sha256", secret).update(`${ts}:${raw}`).digest("hex")}`; };
    const [{ paddle_founder_discount_id: founderId }] = await sql`SELECT paddle_founder_discount_id()`;
    const event = {
      event_id: `evt_bn_paid_${tag}`, event_type: "transaction.completed", occurred_at: "2026-12-11T10:00:00Z",
      data: {
        id: `txn_bn_${tag}`, customer_id: `ctm_bn_${tag}`, discount_id: founderId, currency_code: "TRY",
        details: { totals: { subtotal: "224167", discount: "109842", tax: "22865", grand_total: "137190", currency_code: "TRY" } },
        items: [{ price: { id: "pri_x", product_id: "pro_x", billing_cycle: { interval: "month" } } }],
        custom_data: { userId: pdUser.id, planId: "container-basic", billingCycle: "MONTHLY", invoiceId: pdInv.id },
      },
    };
    const raw = JSON.stringify(event);
    const callbacks = [];
    const first = await processPaddleWebhook({ rawBody: Buffer.from(raw), signature: sign(raw) }, { env: penv, db: sql, logger: log, onPaymentCompleted: (o) => callbacks.push(o) });
    assert.equal(first.outcome.newly_paid, true);
    const replay = await processPaddleWebhook({ rawBody: Buffer.from(raw), signature: sign(raw) }, { env: penv, db: sql, logger: log, onPaymentCompleted: (o) => callbacks.push(o) });
    assert.equal(replay.duplicate, true, "webhook tekrarı yok sayılır");
    assert.equal(callbacks.length, 1);

    // Yol F: sandbox Paddle ödemesi
    const sbUser = await mkUser({ label: "sb" });
    const sbSvc = await mkService(sbUser.id, { sandbox: true });
    const sbInv = await mkInvoice(sbSvc);
    await owner`UPDATE invoices SET is_sandbox = true WHERE id = ${sbInv.id}`;
    await sql`SELECT invoice_mark_paid(${sbInv.id}, ${"CARD"}, ${"paddle"}, ${`txn_sb_${tag}`})`;

    await sweep(sink);
    const paidOf = (id) => sink.forInvoice(id, "OWNER_PAID");
    for (const [name, id, label] of [
      ["Paddle (invoice_mark_paid)", inv.id, "Paddle (kart/PayPal)"],
      ["admin IBAN onayı", ibanInv.id, "Havale/EFT (yönetici onayı)"],
      ["iyzico", iyzInv.id, "iyzico (kart)"],
      ["Paddle webhook", pdInv.id, "Paddle (kart/PayPal)"],
      ["sandbox", sbInv.id, "Paddle (kart/PayPal)"],
    ]) {
      assert.equal(paidOf(id).length, 1, `${name}: tam bir 'ödeme alındı' e-postası`);
      assert.equal(paidOf(id)[0].ctx.provider_label, label, `${name}: sağlayıcı etiketi`);
      assert.ok(paidOf(id)[0].ctx.number && paidOf(id)[0].ctx.email, `${name}: fatura no + müşteri`);
    }
    assert.equal(sink.forInvoice(freeInv.id).length, 0, "0 tutarlı fatura sahibe hiç bildirilmez");
    // Testte SMTP yok: şablona kadar gelen her gönderim denemesi "(gönderilmedi)" satırı yazar.
    const attempts = async (u, invoice) => {
      const original = console.log, lines = [];
      console.log = (...args) => lines.push(args.join(" "));
      try { await notifyInvoice(u.email, await findInvoice(u.id, invoice.id), { paid: true }); } finally { console.log = original; }
      return lines.filter((line) => line.includes("(gönderilmedi)")).length;
    };
    assert.equal(await attempts(freeUser, freeInv), 0, "0 tutarlı fatura müşteriye e-posta üretmez");
    assert.equal(await attempts(customer, inv), 1, "tutarı olan fatura müşteriye gider");
    assert.equal(paidOf(sbInv.id)[0].ctx.is_sandbox, true, "sandbox ödemesi is_sandbox işaretli ([TEST] öneki için)");
    assert.equal(paidOf(inv.id)[0].ctx.is_sandbox, false);
    assert.equal(paidOf(pdInv.id)[0].ctx.discount_kind, "FOUNDER", "webhook indirim türünü yazdı");
    assert.equal(paidOf(pdInv.id)[0].ctx.billing_kind, "INITIAL");
    await sweep(sink);
    for (const id of [inv.id, ibanInv.id, iyzInv.id, pdInv.id, sbInv.id]) assert.equal(paidOf(id).length, 1, "ikinci süpürmede yinelenmez");
    ok("owner mail: paid via Paddle (SQL + webhook + replay), admin IBAN approval, iyzico-style path and sandbox: exactly one each; zero-total invoice: none");

    // ---------------------------------------------------------------- 2) Gerçek [TEST] önekli şablonla uçtan uca (gönderici yerine şablon)
    const mailer = await import("./mailer.js");
    const [ctx] = await sql`SELECT * FROM billing_notice_context(${sbInv.id})`;
    assert.ok(mailer.adminBillingEventTemplate({ event: "OWNER_PAID", ctx }).subject.startsWith("[TEST] "));
    ok("owner mail: sandbox invoice renders with the [TEST] prefix from real DB context");

    // ---------------------------------------------------------------- 3) Faturada indirim dökümü (DV-2026-0022)
    const bd = (await findInvoice(pdUser.id, pdInv.id)).breakdown;
    assert.equal(bd.list_price, "2241.67");
    assert.equal(bd.discount.amount, "1098.42");
    assert.equal(bd.discount.kind, "FOUNDER");
    assert.equal(bd.discount.percent, "49.00");
    assert.equal(bd.net_subtotal, "1143.25");
    assert.equal(bd.tax_amount, "228.65");
    assert.equal(bd.total, "1371.90");
    const listed = (await listInvoices(pdUser.id)).find((i) => i.id === pdInv.id);
    assert.deepEqual(listed.breakdown, bd, "liste ve ayrıntı aynı döküm");
    const [row] = await owner`SELECT subtotal, tax_amount, total, discount_amount FROM invoices WHERE id = ${pdInv.id}`;
    assert.equal(`${row.subtotal}|${row.tax_amount}|${row.total}|${row.discount_amount}`, "1143.25|228.65|1371.90|1098.42", "tutarlar webhook'tan olduğu gibi (KDV matematiği değişmedi)");
    await sql`SELECT invoice_set_discount_meta(${pdInv.id}, ${"CODE"}, ${"KOD123"}, ${50}, ${null})`;
    const coded = (await findInvoice(pdUser.id, pdInv.id)).breakdown.discount;
    assert.deepEqual([coded.kind, coded.code, coded.percent], ["CODE", "KOD123", "50.00"]);
    const { discountLabel } = await import("./invoice-breakdown.js");
    assert.equal(discountLabel(coded, "tr"), "İndirim (KOD123, %50)");
    const fb = (await findInvoice(freeUser.id, freeInv.id)).breakdown;
    assert.equal(fb.discount.kind, "FREE");
    assert.equal(discountLabel(fb.discount, "tr"), "Tam indirim (%100)");
    const plainBd = (await findInvoice(customer.id, inv.id)).breakdown;
    assert.equal(plainBd.discount, null, "indirimsiz faturada döküm boş");
    await assert.rejects(sql`SELECT invoice_set_discount_meta(${inv.id}, ${"BOGUS"}, ${null}, ${null}, ${null})`, /invoices_discount_kind_check/, "geçersiz tür reddedilir");
    ok("discount breakdown: DV-2026-0022 numbers via Paddle webhook, code override, full discount, plain invoice; amounts untouched");

    // ---------------------------------------------------------------- 4) Ödenmedi / terk
    const failSink = ownerSink();
    const abandoned = await mkInvoice(await mkService((await mkUser({ label: "ab" })).id), { ageMinutes: 31 });
    const fresh = await mkInvoice(await mkService((await mkUser({ label: "fresh" })).id), { ageMinutes: 10 });
    const rnUser = await mkUser({ label: "rn" });
    const rnSvc = await mkService(rnUser.id, { status: "ACTIVE", renewal: true, periodEndsAt: new Date(Date.now() - 3600000) });
    const overdueRenewal = await mkInvoice(rnSvc, { renewal: true, periodStartOffsetHours: -30 });
    const notDue = await mkInvoice(await mkService((await mkUser({ label: "rn2" })).id, { status: "ACTIVE", renewal: true }), { renewal: true, periodStartOffsetHours: -3 });
    const cancelled = await mkInvoice(await mkService((await mkUser({ label: "cx" })).id), { ageMinutes: 45 });
    await owner`UPDATE invoices SET status = 'CANCELLED', cancelled_at = now() WHERE id = ${cancelled.id}`;
    await sweep(failSink);
    assert.equal(failSink.forInvoice(abandoned.id, "OWNER_FAILED").length, 1, "30 dk+ ödenmeyen sipariş: ödeme tamamlanmadı");
    assert.equal(failSink.forInvoice(fresh.id, "OWNER_FAILED").length, 0, "taze sipariş: henüz değil");
    assert.equal(failSink.forInvoice(overdueRenewal.id, "OWNER_FAILED").length, 1, "vadesi geçen yenileme: ödenmedi");
    assert.equal(failSink.forInvoice(overdueRenewal.id, "OWNER_FAILED")[0].ctx.billing_kind, "RENEWAL");
    assert.equal(failSink.forInvoice(notDue.id, "OWNER_FAILED").length, 0, "vadesi gelmemiş yenileme: değil");
    assert.equal(failSink.forInvoice(cancelled.id, "OWNER_FAILED").length, 0, "iptal edilmiş fatura: ödenmedi sayılmaz");
    await sweep(failSink);
    assert.equal(failSink.forInvoice(abandoned.id, "OWNER_FAILED").length, 1);
    // Ödenmesi yarışırsa (talepten sonra, gönderimden önce) eski olay gönderilmez: bağlam yeniden doğrulanır.
    const raceInv = await mkInvoice(await mkService((await mkUser({ label: "stale" })).id), { ageMinutes: 40 });
    const staleSink = ownerSink();
    const racingSend = async (args) => { throw new Error("must not send"); };
    await sql`SELECT invoice_mark_paid(${raceInv.id}, ${"CARD"}, ${"paddle"}, ${`txn_r_${tag}`})`;
    await notices.deliverOwnerBillingEvents({ send: racingSend, limit: 100, logger: log, invoiceId: raceInv.id });
    assert.equal(staleSink.calls.length, 0);
    assert.equal((await noticeRow(raceInv.id, "OWNER_FAILED")), undefined, "ödenmiş faturaya 'ödenmedi' kaydı açılmaz");
    ok("owner mail: abandoned order (30 min), overdue renewal; not for fresh, not-yet-due, cancelled or already-paid invoices");

    // ---------------------------------------------------------------- 5) Paddle ödeme başarısız / past_due webhook'ları
    const probs = [];
    const onPaymentFailed = (p) => probs.push(p);
    const failEvent = { event_id: `evt_fail_${tag}`, event_type: "transaction.payment_failed", occurred_at: "2026-12-11T10:00:00Z",
      data: { id: `txn_f_${tag}`, customer_id: `ctm_f_${tag}`, currency_code: "USD", details: { totals: { grand_total: "3480", currency_code: "USD" } },
        payments: [{ error_code: "declined" }], custom_data: { userId: customer.id } } };
    const failRaw = JSON.stringify(failEvent);
    const f1 = await processPaddleWebhook({ rawBody: Buffer.from(failRaw), signature: sign(failRaw) }, { env: penv, db: sql, logger: log, onPaymentFailed });
    const f2 = await processPaddleWebhook({ rawBody: Buffer.from(failRaw), signature: sign(failRaw) }, { env: penv, db: sql, logger: log, onPaymentFailed });
    assert.equal(f1.handled, true);
    assert.equal(f2.duplicate, true);
    assert.equal(probs.length, 1, "webhook tekrarı ikinci bildirim üretmez");
    assert.equal(probs[0].amount, 34.8);
    assert.equal(probs[0].currency, "USD");
    assert.match(probs[0].reason, /declined/);
    const problemSink = ownerSink();
    const r1 = await notices.notifyOwnerPaymentProblem({ ...probs[0], send: problemSink.send, logger: log });
    const r2 = await notices.notifyOwnerPaymentProblem({ ...probs[0], send: problemSink.send, logger: log });
    assert.equal(r1.sent, true);
    assert.equal(r2.duplicate, true, "aynı anahtar ikinci kez gönderilmez");
    assert.equal(problemSink.calls.length, 1);
    assert.equal(problemSink.calls[0].event, "PAYMENT_FAILED");
    assert.equal(problemSink.calls[0].ctx.email, customer.email, "kullanıcı bağlamdan bulundu");
    assert.equal(problemSink.calls[0].ctx.total, 34.8);
    // Abonelik past_due: abonelik + dönem sonu anahtarı; tekrarlanan güncelleme tek bildirim.
    const pastDue = (id) => ({ event_id: id, event_type: "subscription.updated", occurred_at: "2026-12-11T11:00:00Z",
      data: { id: `sub_bn_${tag}`, customer_id: `ctm_f_${tag}`, status: "past_due", currency_code: "USD",
        items: [{ price: { id: "pri_x", product_id: "pro_x", billing_cycle: { interval: "month" } } }],
        current_billing_period: { starts_at: "2026-11-11T11:00:00Z", ends_at: "2026-12-11T11:00:00Z" },
        custom_data: { userId: customer.id, planId: "container-basic", billingCycle: "MONTHLY" } } });
    const pdProbs = [];
    for (const id of [`evt_pd1_${tag}`, `evt_pd2_${tag}`]) {
      const r = JSON.stringify(pastDue(id));
      await processPaddleWebhook({ rawBody: Buffer.from(r), signature: sign(r) }, { env: penv, db: sql, logger: log, stopDeployments: async () => {}, stopDatabases: async () => {}, onPaymentFailed: (p) => pdProbs.push(p) });
    }
    assert.equal(pdProbs.length, 2, "iki farklı webhook olayı iki geri çağrı üretir…");
    assert.equal(pdProbs[0].dedupeKey, pdProbs[1].dedupeKey, "…ama aynı anahtarı taşır");
    const pdSink = ownerSink();
    for (const p of pdProbs) await notices.notifyOwnerPaymentProblem({ ...p, send: pdSink.send, logger: log });
    assert.equal(pdSink.calls.length, 1, "aynı dönem için tek 'yenileme tahsilatı başarısız' e-postası");
    ok("owner mail: Paddle payment_failed and past_due webhooks notify once (replay + same-period repeats deduped)");

    // ---------------------------------------------------------------- 6) Internal
    process.env.INTERNAL_MODE = "true";
    try {
      const internalSvc = await mkService((await mkUser({ label: "internal" })).id);
      const internalInv = await mkInvoice(internalSvc, { ageMinutes: 90 });
      const internalSink = ownerSink();
      await sweep(internalSink);
      const internalRec = recoverySink();
      await notices.deliverRecoveryMails({ send: internalRec.send, config: rcfg(), logger: log });
      assert.equal(internalSink.forInvoice(internalInv.id).length + internalRec.forInvoice(internalInv.id).length, 0, "Internal'da hiçbir bildirim yok");
      assert.equal(await noticeRow(internalInv.id, "OWNER_CREATED"), undefined);
      const internalSummary = await runBillingCycle({ internal: true });
      assert.equal(internalSummary.ownerNotified, 0);
      assert.equal(internalSummary.recoveryMailed, 0);
    } finally { delete process.env.INTERNAL_MODE; }
    // Sonra normal moda dönünce aynı fatura işlenebilir (Internal'da talep tüketilmedi).
    ok("Internal mode: no owner mail, no recovery mail, no ledger rows");
  }

  // ---------------------------------------------------------------- 7) Kurtarma dizisi: zamanlama, tek e-posta/aşama
  {
    const mk = async (label, opts = {}, invOpts = {}) => {
      const u = await mkUser({ label, ...(opts.user ?? {}) });
      const s = await mkService(u.id, opts.service);
      const i = await mkInvoice(s, invOpts);
      return { u, s, i };
    };
    const rs = recoverySink();
    const run = (over = {}, deps = {}) => notices.deliverRecoveryMails({ send: rs.send, isSuppressed: async () => false, config: rcfg(over), logger: log, ...deps });

    const young = await mk("young", {}, { ageMinutes: 10 });
    const s1 = await mk("s1", {}, { ageMinutes: 61 });
    const s2 = await mk("s2", {}, { ageMinutes: 25 * 60 });
    const s3 = await mk("s3", {}, { ageMinutes: 41 * 60 });
    const expired = await mk("expired", {}, { ageMinutes: 50 * 60 });
    await run(); await run();
    assert.deepEqual(rs.forInvoice(young.i.id), [], "10 dk: henüz yok");
    assert.deepEqual(rs.forInvoice(s1.i.id), ["RECOVERY_INITIAL_1"], "~1 sa: yardım e-postası, bir kez");
    assert.deepEqual(rs.forInvoice(s2.i.id), ["RECOVERY_INITIAL_2"], "~24 sa: değer hatırlatması; kaçırılan 1. aşama geriye dönük gönderilmez");
    assert.deepEqual(rs.forInvoice(s3.i.id), ["RECOVERY_INITIAL_3"], "~40 sa: son nazik not");
    assert.deepEqual(rs.forInvoice(expired.i.id), [], "vade geçti: sipariş zaten iptal olacak, e-posta yok");
    const sent1 = rs.calls.find((c) => c.invoice.id === s1.i.id);
    assert.equal(sent1.to, s1.u.email);
    assert.equal(sent1.lang, "tr");
    assert.equal(sent1.cardEnabled, false);
    assert.equal(sent1.invoice.plan_name?.length > 0, true, "plan bilgisi bağlamda");
    assert.equal(Number(sent1.invoice.app_quota), 6);
    for (const r of [s1, s2, s3]) assert.equal((await owner`SELECT outcome FROM billing_notices WHERE invoice_id = ${r.i.id}`)[0].outcome, "SENT");
    ok("recovery: 10 min none, ~1 h stage 1, ~24 h stage 2 (no back-fill of stage 1), ~40 h stage 3, past due none; one mail per stage per invoice");

    // Aynı fatura zamanla 1 -> 2 -> 3; en az aralık ayarı uygulanır.
    const seq = await mk("seq", {}, { ageMinutes: 61 });
    await run({ minGapMinutes: 240 });
    assert.deepEqual(rs.forInvoice(seq.i.id), ["RECOVERY_INITIAL_1"]);
    await ageTo(seq.i.id, 25 * 60);
    await run({ minGapMinutes: 240 });
    assert.deepEqual(rs.forInvoice(seq.i.id), ["RECOVERY_INITIAL_1"], "en az aralık dolmadan sonraki aşama gitmez");
    await run({ minGapMinutes: 0 });
    assert.deepEqual(rs.forInvoice(seq.i.id), ["RECOVERY_INITIAL_1", "RECOVERY_INITIAL_2"]);
    await ageTo(seq.i.id, 41 * 60);
    await run(); await run();
    assert.deepEqual(rs.forInvoice(seq.i.id), ["RECOVERY_INITIAL_1", "RECOVERY_INITIAL_2", "RECOVERY_INITIAL_3"], "her aşama yalnız bir kez");
    ok("recovery: sequence 1 → 2 → 3 on one invoice, min-gap respected, never repeated");

    // Özelleştirilmiş süreler
    const custom = await mk("custom", {}, { ageMinutes: 20 });
    await run({ initialMinutes: [15, 600, 1200] });
    assert.deepEqual(rs.forInvoice(custom.i.id), ["RECOVERY_INITIAL_1"], "süreler ayarlanabilir");

    // Durma kuralları
    const paid = await mk("paid", {}, { ageMinutes: 61 });
    await sql`SELECT invoice_mark_paid(${paid.i.id}, ${"CARD"}, ${"paddle"}, ${`txn_p_${tag}`})`;
    const cancel = await mk("cancel", {}, { ageMinutes: 61 });
    await owner`UPDATE invoices SET status = 'CANCELLED' WHERE id = ${cancel.i.id}`;
    const suspUser = await mk("suspuser", { user: { status: "SUSPENDED" } }, { ageMinutes: 61 });
    const delUser = await mk("deluser", { user: { status: "DELETED" } }, { ageMinutes: 61 });
    const suspSvc = await mk("suspsvc", { service: { status: "SUSPENDED" } }, { ageMinutes: 61 });
    const cancelSvc = await mk("cancelsvc", { service: { status: "CANCELLED" } }, { ageMinutes: 61 });
    const sandbox = await mk("sandbox", {}, { ageMinutes: 61 });
    await owner`UPDATE invoices SET is_sandbox = true WHERE id = ${sandbox.i.id}`;
    const sandboxSvc = await mk("sandboxsvc", { service: { sandbox: true } }, { ageMinutes: 61 });
    const zero = await mk("zero", {}, { ageMinutes: 61 });
    await owner`UPDATE invoices SET subtotal = 0, tax_amount = 0, total = 0 WHERE id = ${zero.i.id}`;
    const adminUser = await mk("adminuser", { user: { role: "admin" } }, { ageMinutes: 61 });
    const unverified = await mk("unver", { user: { verified: false } }, { ageMinutes: 61 });
    const bounced = await mk("bounced", {}, { ageMinutes: 61 });
    await owner`INSERT INTO auth_mail_suppressions(email_hash, reason) VALUES(${hash(bounced.u.email)}, 'HARD_BOUNCE')`;
    const ses = await mk("ses", {}, { ageMinutes: 61 });
    const attempt = await mk("attempt", {}, { ageMinutes: 61 });
    await owner`INSERT INTO payment_attempts(user_id, invoice_id, conversation_id, amount, status) VALUES(${attempt.u.id}, ${attempt.i.id}, ${`conv-${tag}`}, 100, 'PENDING')`;
    const noService = await mk("noservice", {}, { ageMinutes: 61 });
    await owner`UPDATE invoices SET service_id = NULL WHERE id = ${noService.i.id}`;
    await run({}, { isSuppressed: async (email) => email === ses.u.email });
    for (const [name, r] of [["ödendi", paid], ["iptal", cancel], ["hesap askıda", suspUser], ["hesap silinmiş", delUser], ["hizmet askıda", suspSvc], ["hizmet iptal", cancelSvc],
      ["sandbox fatura", sandbox], ["sandbox hizmet", sandboxSvc], ["₺0 fatura", zero], ["yönetici hesabı", adminUser], ["doğrulanmamış", unverified],
      ["bounce listesi", bounced], ["aktif ödeme denemesi", attempt], ["hizmetsiz fatura", noService]]) {
      assert.deepEqual(rs.forInvoice(r.i.id), [], `${name}: kurtarma e-postası yok`);
    }
    assert.deepEqual(rs.forInvoice(ses.i.id), [], "SES/operatör bastırma listesi: gönderilmez");
    assert.equal((await noticeRow(ses.i.id, "RECOVERY_INITIAL_1")).outcome, "SKIPPED_SUPPRESSED", "bastırma sonucu deftere yazıldı, tekrar denenmez");
    ok("recovery: stops on PAID/CANCELLED, suspended/deleted user or service; skips sandbox, $0, admin, unverified, bounced/suppressed, in-progress payment");

    // Ödendikten sonra gelen aşama: 1. aşama gitti, sonra ödendi → 2. aşama yok
    const mid = await mk("mid", {}, { ageMinutes: 61 });
    await run();
    assert.deepEqual(rs.forInvoice(mid.i.id), ["RECOVERY_INITIAL_1"]);
    await sql`SELECT invoice_mark_paid(${mid.i.id}, ${"CARD"}, ${"paddle"}, ${`txn_m_${tag}`})`;
    await ageTo(mid.i.id, 25 * 60);
    await run();
    assert.deepEqual(rs.forInvoice(mid.i.id), ["RECOVERY_INITIAL_1"], "ödemeden sonra 2. aşama yok");

    // Bülten çıkışı: işlemsel 1. aşama gider, satış tonlu 2. aşama gitmez
    const optOut = await mk("optout", {}, { ageMinutes: 61 });
    await owner`INSERT INTO newsletter_opt_outs(email) VALUES(${optOut.u.email.toLowerCase()})`;
    await run();
    assert.deepEqual(rs.forInvoice(optOut.i.id), ["RECOVERY_INITIAL_1"], "çıkış yapan da ödeme yardımı alır");
    await ageTo(optOut.i.id, 25 * 60);
    await run();
    assert.deepEqual(rs.forInvoice(optOut.i.id), ["RECOVERY_INITIAL_1"], "bülten çıkışı: 2. aşama yok");
    ok("recovery: stopped after payment; newsletter opt-out keeps only the transactional first mail");

    // SMTP hatası: email_outbox yeniden dener, ledger tekrar göndermez
    const boom = await mk("boom", {}, { ageMinutes: 61 });
    const failing = { calls: 0, send: async () => { failing.calls += 1; throw Object.assign(new Error("smtp down"), { code: "ECONNECTION" }); } };
    await notices.deliverRecoveryMails({ send: failing.send, isSuppressed: async () => false, config: rcfg(), logger: log });
    await notices.deliverRecoveryMails({ send: failing.send, isSuppressed: async () => false, config: rcfg(), logger: log });
    assert.equal((await noticeRow(boom.i.id, "RECOVERY_INITIAL_1")).outcome, "OUTBOX_RETRY");
    assert.ok(failing.calls >= 1);
    const callsAfterFirst = failing.calls;
    await notices.deliverRecoveryMails({ send: failing.send, isSuppressed: async () => false, config: rcfg(), logger: log });
    assert.equal(failing.calls, callsAfterFirst, "ledger ikinci kez göndermez (yeniden deneme email_outbox'ta)");
    ok("recovery: SMTP failure is handed to email_outbox retry; the ledger never re-sends");

    // Yenileme yardımı
    const helper = await mk("helper", { service: { status: "ACTIVE", renewal: true } }, { renewal: true, periodStartOffsetHours: -3 });
    const helperTrial = await mk("helpertrial", { service: { status: "ACTIVE", renewal: true, trial: true } }, { renewal: true, periodStartOffsetHours: -3 });
    const helperFuture = await mk("helperfuture", { service: { status: "ACTIVE", renewal: true } }, { renewal: true, periodStartOffsetHours: 48 });
    const helperLate = await mk("helperlate", { service: { status: "ACTIVE", renewal: true } }, { renewal: true, periodStartOffsetHours: -30 });
    const helperSusp = await mk("helpersusp", { service: { status: "SUSPENDED", renewal: true } }, { renewal: true, periodStartOffsetHours: -3 });
    await run(); await run();
    assert.deepEqual(rs.forInvoice(helper.i.id), ["RENEWAL_HELPER"], "dönem bitti, vade gelmedi: bir yardım e-postası");
    assert.deepEqual(rs.forInvoice(helperTrial.i.id), [], "deneme: kart sorunu yok (trial-end-value kapsar)");
    assert.deepEqual(rs.forInvoice(helperFuture.i.id), [], "dönem bitmeden yok");
    assert.deepEqual(rs.forInvoice(helperLate.i.id), [], "vade geçti: askıya alma/askı e-postası devrede");
    assert.deepEqual(rs.forInvoice(helperSusp.i.id), []);
    const helperMail = rs.calls.find((c) => c.invoice.id === helper.i.id);
    assert.ok(helperMail.invoice.due_at > new Date(), "gerçek askıya alma tarihi (due_at) bağlamda");
    const off = await mk("helperoff", { service: { status: "ACTIVE", renewal: true } }, { renewal: true, periodStartOffsetHours: -3 });
    await run({ renewalHelper: false });
    assert.deepEqual(rs.forInvoice(off.i.id), [], "ayar kapalı");
    ok("renewal helper: one mail between period end and the real suspension time; not for trials, not after due, switchable");

    // Faturalama turu: kablolama (SMTP yok → FAILED kayıt) + overdue/askı birleşmesi
    const cyc = await mk("cycle", {}, { ageMinutes: 5 });
    // Tur başına en çok 20 olay işlenir (yük sınırı); önceki bölümlerin biriken faturaları birkaç turda erir.
    let summary;
    let created;
    for (let n = 0; n < 8 && !created; n++) {
      summary = await runBillingCycle();
      created = await noticeRow(cyc.i.id, "OWNER_CREATED");
    }
    assert.equal(typeof summary.ownerNotified, "number");
    assert.equal(typeof summary.recoveryMailed, "number");
    assert.ok(created, "faturalama turu sahip bildirimini talep etti");
    // Birleşme: askıya alınan yenilemede ayrı 'vade geçti' e-postası gönderilmez, hatırlatma kapanır.
    const dunUser = await mkUser({ label: "dun" });
    const dunSvc = await mkService(dunUser.id, { status: "ACTIVE", renewal: true, periodEndsAt: new Date(Date.now() - 86400000 * 2) });
    const dunInv = await mkInvoice(dunSvc, { renewal: true, periodStartOffsetHours: -30 });
    await runBillingCycle();
    const [dunState] = await owner`SELECT s.status AS service, i.overdue_reminded_at FROM invoices i JOIN services s ON s.id = i.service_id WHERE i.id = ${dunInv.id}`;
    assert.equal(dunState.service, "SUSPENDED");
    assert.ok(dunState.overdue_reminded_at, "hatırlatma kapatıldı (askıya alma e-postası zaten gitti)");
    const dunOutbox = await owner`SELECT kind FROM email_outbox WHERE user_id = ${dunUser.id} ORDER BY created_at`;
    assert.ok(!dunOutbox.some((r) => r.kind === "invoice_overdue"), "aynı anda ikinci (vade geçti) e-postası yok");
    ok("billing cycle runs both stages; an invoice suspended in the same cycle gets the suspension mail only (no duplicate overdue mail)");
  }

  // ---------------------------------------------------------------- 8) notifyInvoice kancası (iyzico #320 dahil tüm ortak yol)
  {
    const hookUser = await mkUser({ label: "hook" });
    const hookSvc = await mkService(hookUser.id);
    const hookInv = await mkInvoice(hookSvc);
    await sql`SELECT invoice_mark_paid(${hookInv.id}, ${"CREDIT_CARD"}, ${"iyzico"}, ${"hook-ref"})`;
    const [fresh] = await owner`SELECT * FROM invoices WHERE id = ${hookInv.id}`;
    await notifyInvoice(hookUser.email, fresh, { paid: true });
    let created, paid;
    for (let i = 0; i < 30 && !(created && paid); i++) {
      created = await noticeRow(hookInv.id, "OWNER_CREATED");
      paid = await noticeRow(hookInv.id, "OWNER_PAID");
      if (!(created && paid)) await sleep(100);
    }
    assert.ok(created && paid, "notifyInvoice(paid) hem 'sipariş' hem 'ödeme alındı' olayını talep etti");
    assert.equal(paid.attempts, 1);
    ok("notifyInvoice hook: any path that calls it (order, auto-pay, free, iyzico/Paddle results) notifies the owner without extra wiring");
  }

  // ---------------------------------------------------------------- 9) Yeniden deneme uygunluğu (askıya alma faturayı UNPAID bırakır)
  {
    const mk = async (label, svcOpts, invOpts) => {
      const u = await mkUser({ label });
      const sv = await mkService(u.id, svcOpts);
      const inv = await mkInvoice(sv, invOpts);
      return { u, sv, inv };
    };
    const eligible = (id, notice) => notices.recoveryStillEligible(id, notice, { config: rcfg() });
    const good = await mk("el-ok", { status: "ACTIVE", renewal: true }, { renewal: true, periodStartOffsetHours: -3 });
    assert.equal(await eligible(good.inv.id, "RENEWAL_HELPER"), true);
    assert.equal(await eligible(good.inv.id, "RECOVERY_INITIAL_1"), false, "tür/aşama uyuşmazlığı");
    // hizmet askıya alındı, fatura UNPAID kaldı
    await owner`UPDATE services SET status = 'SUSPENDED' WHERE id = ${good.sv.id}`;
    assert.equal(await eligible(good.inv.id, "RENEWAL_HELPER"), false, "askıdaki hizmet: yeniden deneme gitmez");
    await owner`UPDATE services SET status = 'ACTIVE' WHERE id = ${good.sv.id}`;
    assert.equal(await eligible(good.inv.id, "RENEWAL_HELPER"), true);
    await owner`UPDATE invoices SET due_at = now() - interval '1 minute' WHERE id = ${good.inv.id}`;
    assert.equal(await eligible(good.inv.id, "RENEWAL_HELPER"), false, "vade geçti: askıya alma e-postası devralır");
    const initial = await mk("el-init", {}, { ageMinutes: 70 });
    assert.equal(await eligible(initial.inv.id, "RECOVERY_INITIAL_1"), true);
    await owner`UPDATE invoices SET is_sandbox = true WHERE id = ${initial.inv.id}`;
    assert.equal(await eligible(initial.inv.id, "RECOVERY_INITIAL_1"), false, "sandbox");
    await owner`UPDATE invoices SET is_sandbox = false, subtotal = 0, tax_amount = 0, total = 0 WHERE id = ${initial.inv.id}`;
    assert.equal(await eligible(initial.inv.id, "RECOVERY_INITIAL_1"), false, "₺0");
    await owner`UPDATE invoices SET subtotal = 100, tax_amount = 20, total = 120 WHERE id = ${initial.inv.id}`;
    await owner`INSERT INTO auth_mail_suppressions(email_hash, reason) VALUES(${hash(initial.u.email)}, 'HARD_BOUNCE')`;
    assert.equal(await eligible(initial.inv.id, "RECOVERY_INITIAL_1"), false, "bastırma listesi");
    assert.equal(await notices.recoveryStillEligible(good.inv.id, "RENEWAL_HELPER", { config: rcfg({ renewalHelper: false }) }), false, "ayar kapalı");
    process.env.INTERNAL_MODE = "true";
    try { assert.equal(await eligible(initial.inv.id, "RECOVERY_INITIAL_1"), false, "Internal"); } finally { delete process.env.INTERNAL_MODE; }
    // Uçtan uca: retryRow gerçek uygunluk kapısıyla askıdaki hizmete göndermez.
    const { retryRow } = await import("./email-outbox-retry.js");
    const susp = await mk("el-susp", { status: "ACTIVE", renewal: true }, { renewal: true, periodStartOffsetHours: -3 });
    await owner`UPDATE services SET status = 'SUSPENDED' WHERE id = ${susp.sv.id}`;
    const sent = [];
    const [outRow] = await owner`INSERT INTO email_outbox(user_id, kind, recipient_hash, recipient_domain, status, attempts, context, next_retry_at)
      VALUES(${susp.u.id}, 'billing_recovery', ${hash(susp.u.email)}, 'bn.dev', 'FAILED', 1, ${owner.json({ invoiceId: susp.inv.id, stage: "RENEWAL_HELPER" })}, now()) RETURNING id, kind, user_id, context`;
    const res = await retryRow(outRow, { getInvoice: async () => ({ id: susp.inv.id, status: "UNPAID" }), isSuppressed: async () => false,
      senders: { billing_recovery: async (a) => { sent.push(a); return { delivered: true }; } } });
    assert.equal(res.outcome, "NOT_APPLICABLE");
    assert.equal(sent.length, 0);
    ok("retry eligibility: suspended service, past due, sandbox, $0, suppressed, switch off and Internal all block a retried recovery mail");
  }

  // ---------------------------------------------------------------- 10) "Kartla ilgili sorun" yalnız kayıtlı başarısız girişimle
  {
    const u = await mkUser({ label: "pf" });
    const sv = await mkService(u.id, { status: "ACTIVE", renewal: true });
    const inv = await mkInvoice(sv, { renewal: true, periodStartOffsetHours: -3 });
    assert.equal((await sql`SELECT payment_failure FROM billing_notice_context(${inv.id})`)[0].payment_failure, false, "deneme yok: iddia yok");
    await owner`INSERT INTO payment_attempts(user_id, invoice_id, conversation_id, amount, status) VALUES(${u.id}, ${inv.id}, ${`conv-pf-${tag}`}, 100, 'FAILED')`;
    assert.equal((await sql`SELECT payment_failure FROM billing_notice_context(${inv.id})`)[0].payment_failure, true, "başarısız deneme kayıtlı");
    const u2 = await mkUser({ label: "pf2" });
    const sv2 = await mkService(u2.id, { status: "ACTIVE", renewal: true });
    const inv2 = await mkInvoice(sv2, { renewal: true, periodStartOffsetHours: -3 });
    await owner`INSERT INTO paddle_customers(customer_id, user_id, email) VALUES(${`ctm_pf_${tag}`}, ${u2.id}, ${u2.email}) ON CONFLICT DO NOTHING`.catch(() => {});
    await owner`INSERT INTO paddle_subscriptions(subscription_id, customer_id, user_id, service_id, status, price_id, product_id)
      VALUES(${`sub_pf_${tag}`}, ${`ctm_pf_${tag}`}, ${u2.id}, ${sv2.id}, 'past_due', 'pri_x', 'pro_x')`;
    assert.equal((await sql`SELECT payment_failure FROM billing_notice_context(${inv2.id})`)[0].payment_failure, true, "Paddle past_due kayıtlı");
    const mailer = await import("./mailer.js");
    const [c1] = await sql`SELECT * FROM billing_notice_context(${inv2.id})`;
    const neutral = mailer.billingRecoveryTemplate({ name: "Ada", lang: "tr", notice: "RENEWAL_HELPER", invoice: { ...c1, id: c1.invoice_id, payment_failure: false }, cardEnabled: true });
    const failed = mailer.billingRecoveryTemplate({ name: "Ada", lang: "tr", notice: "RENEWAL_HELPER", invoice: { ...c1, id: c1.invoice_id }, cardEnabled: true });
    assert.equal(neutral.subject, "Yenileme faturanız henüz ödenmedi");
    assert.match(failed.subject, /Kartınızla ilgili bir sorun olabilir/);
    ok("renewal copy: neutral by default; card-problem wording only with a recorded failed attempt / Paddle past_due and card enabled");
  }

  // ---------------------------------------------------------------- 11) %100 kurucu indirimi (IBAN yolu)
  {
    const u = await mkUser({ label: "f100" });
    const sv = await mkService(u.id);
    await owner`UPDATE services SET discount_percent = 100, unit_price = 0 WHERE id = ${sv.id}`;
    const [svc] = await owner`SELECT * FROM services WHERE id = ${sv.id}`;
    const { invoiceForService } = await import("./invoices.js");
    const inv = await invoiceForService(svc, { planName: "Starter", autoPay: false });
    invoiceIds.push(inv.id);
    const b = (await findInvoice(u.id, inv.id)).breakdown;
    const { discountLabel } = await import("./invoice-breakdown.js");
    assert.ok(b.discount, "%100 kurucu indirimi de satır üretir");
    assert.equal(b.discount.kind, "FOUNDER");
    assert.equal(discountLabel(b.discount, "tr"), "Kurucu indirimi (%100)");
    assert.ok(Number(b.discount.amount) > 0, "liste fiyatı plan fiyatından türetildi");
    assert.equal(b.list_price, b.discount.amount);
    assert.equal(b.total, "0.00", "toplam değişmedi");
    ok("100% founder discount: shows 'Kurucu indirimi (%100)' with the plan list price");
  }

  // ---------------------------------------------------------------- 12) İlk çalıştırma kesiti: migration öncesi faturalara hiçbir "ödenmedi"/kurtarma e-postası gitmez
  {
    const pre = [];
    for (const [label, age, kind] of [["pre-young", 10, "INITIAL"], ["pre-1", 61, "INITIAL"], ["pre-2", 25 * 60, "INITIAL"], ["pre-3", 41 * 60, "INITIAL"]]) {
      const u = await mkUser({ label });
      pre.push(await mkInvoice(await mkService(u.id), { ageMinutes: age }));
    }
    const preRenewal = await mkInvoice(await mkService((await mkUser({ label: "pre-rn" })).id, { status: "ACTIVE", renewal: true }), { renewal: true, periodStartOffsetHours: -3 });
    pre.push(preRenewal);
    const preIds = pre.map((i) => i.id);
    // Migration'ı yeniden çalıştır: işaret satırı yoksa yedekleme çalışır (gerçek dağıtımın ilk uygulaması).
    await owner`DELETE FROM billing_notices WHERE dedupe_key = 'migration:238:backfill'`;
    await owner`DELETE FROM billing_notices WHERE invoice_id IN ${owner(preIds)}`;
    const fs = await import("node:fs");
    await owner.unsafe(fs.readFileSync(new URL("../../db/238_billing_comms.sql", import.meta.url), "utf8"));
    const rows = await owner`SELECT dedupe_key, outcome FROM billing_notices WHERE invoice_id IN ${owner(preIds)}`;
    for (const inv of pre) {
      for (const notice of ["RECOVERY_INITIAL_1", "RECOVERY_INITIAL_2", "RECOVERY_INITIAL_3", "RENEWAL_HELPER", "OWNER_FAILED"]) {
        const r = rows.find((x) => x.dedupe_key === `inv:${inv.id}:${notice}`);
        assert.equal(r?.outcome, "BACKFILLED", `${inv.number}: ${notice} migration öncesi fatura için kapatıldı`);
      }
    }
    const rs = recoverySink();
    await notices.deliverRecoveryMails({ send: rs.send, isSuppressed: async () => false, config: rcfg(), logger: log });
    const ow = ownerSink();
    await notices.deliverOwnerBillingEvents({ send: ow.send, limit: 100, logger: log });
    for (const inv of pre) {
      assert.deepEqual(rs.forInvoice(inv.id), [], `${inv.number}: kurtarma e-postası yok`);
      assert.equal(ow.forInvoice(inv.id, "OWNER_FAILED").length, 0, `${inv.number}: sahibe 'ödenmedi' yok`);
    }
    // Migration'dan SONRA kesilen fatura diziye girer.
    const fresh = await mkInvoice(await mkService((await mkUser({ label: "post" })).id), { ageMinutes: 61 });
    await notices.deliverRecoveryMails({ send: rs.send, isSuppressed: async () => false, config: rcfg(), logger: log });
    assert.deepEqual(rs.forInvoice(fresh.id), ["RECOVERY_INITIAL_1"], "migration sonrası fatura normal diziye girer");
    ok("first-run cutoff: every pre-existing UNPAID invoice is backfilled (no recovery, no 'abandoned' owner mail); later invoices follow the sequence");
  }
} finally {
  const ids = userIds;
  if (ids.length) {
    await owner`DELETE FROM billing_notices WHERE invoice_id IN (SELECT id FROM invoices WHERE user_id IN ${owner(ids)})`.catch(() => {});
    await owner`DELETE FROM email_outbox WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM payment_attempts WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM payments WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM invoices WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM paddle_subscriptions WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM paddle_customers WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM services WHERE user_id IN ${owner(ids)}`.catch(() => {});
    await owner`DELETE FROM users WHERE id IN ${owner(ids)}`.catch(() => {});
  }
  await owner`DELETE FROM paddle_webhook_events WHERE event_id LIKE ${`%${tag}`}`.catch(() => {});
  await owner`DELETE FROM billing_notices WHERE dedupe_key LIKE ${`problem:%${tag}%`} OR dedupe_key LIKE ${`%${tag}`}`.catch(() => {});
  await sql.end({ timeout: 2 }).catch(() => {});
  await redis.quit().catch(() => {});
  await owner.end({ timeout: 2 }).catch(() => {});
}

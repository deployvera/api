import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import {
  canonicalizeEmail,
  isDisposableEmail,
  createTrialService,
  hasClaimedTrial,
  trialRiskContext,
  TrialError,
} from "./trial.js";
import { invoiceForService } from "./invoices.js";
import { control as controlDeployment, DeployError } from "./deployments.js";

const owner = postgres({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || "hosting",
  username: process.env.DB_OWNER || "tiramisu",
  password: process.env.POSTGRES_PASSWORD || "ci_owner_password",
});

const marker = `trial-smoke-${Date.now()}`;
const TRIAL_PLAN = "container-basic";
const INELIGIBLE_TRIAL_PLAN = "container-standard";
const risk = (value) => ({
  networkFingerprint: crypto.createHash("sha256").update(`${marker}:${value}`).digest("hex"),
  deviceFingerprint: crypto.createHash("sha256").update(`${marker}:device:${value}`).digest("hex"),
});

const makeUser = async (emailLocal) => {
  const email = `${marker}-${emailLocal}@example.invalid`;
  const [{ id }] = await owner`
    INSERT INTO users (email, password, status, email_verified, country)
    VALUES (${email}, 'not-a-real-hash', 'ACTIVE', true, 'TR')
    RETURNING id
  `;
  return { id, email };
};

let originalTrialDays = null;
try {
  // --- kanonikleştirme -----------------------------------------------------
  assert.equal(canonicalizeEmail("Ada.Lovelace+trial@GMAIL.com"), "adalovelace@gmail.com");
  assert.equal(canonicalizeEmail("ada.lovelace@googlemail.com"), "adalovelace@gmail.com");
  assert.equal(canonicalizeEmail("ada+trial@example.com"), "ada@example.com");
  // Gmail dışında nokta anlamlı olabilir; yalnızca +etiket atılmalı.
  assert.equal(canonicalizeEmail("a.da@example.com"), "a.da@example.com");
  console.log("✓ e-posta kanonikleştirme (Gmail nokta/+etiket, genel +etiket)");

  assert.equal(isDisposableEmail("test@mailinator.com"), true);
  assert.equal(isDisposableEmail("test@mail.mailinator.com"), true, "alt alan adı da yakalanmalı");
  assert.equal(isDisposableEmail("test@ornek-sirket.com"), false);
  console.log("✓ bilinen geçici e-posta alan adları tanınıyor");

  // db/254: yeni siparişlere deneme kapalı. Mevcut deneme hizmetlerinin yollarını
  // sınamak için plana testin süresince geçici olarak 14 gün yazılır (finally'de geri alınır).
  const [campaignPlan] = await owner`SELECT trial_days FROM plans WHERE id = ${TRIAL_PLAN}`;
  assert.equal(campaignPlan.trial_days, null, "Studio yeni siparişlere deneme sunmamalı");
  const closedUser = await makeUser("closed");
  await assert.rejects(
    () => createTrialService(closedUser.id, closedUser.email, { planId: TRIAL_PLAN, risk: risk("closed") }),
    (error) => error instanceof TrialError && error.code === "PLAN_NOT_TRIAL_ELIGIBLE",
  );
  originalTrialDays = campaignPlan.trial_days;
  await owner`UPDATE plans SET trial_days = 14 WHERE id = ${TRIAL_PLAN}`;
  console.log("✓ yeni siparişe deneme kapalı; mevcut deneme yolları için plan geçici olarak açıldı");

  assert.equal(
    trialRiskContext({ ip: "2001:db8::1", userAgent: "smoke" }).networkFingerprint,
    trialRiskContext({ ip: "2001:0db8:0000:0000::2", userAgent: "smoke" }).networkFingerprint,
    "eşdeğer IPv6 yazımları aynı /64 risk ağına düşmeli",
  );
  console.log("✓ IPv4 /24 ve kanonik IPv6 /64 risk ağları üretiliyor");

  // --- deneme hakkı: bir kez, kalıcı ----------------------------------------
  const first = await makeUser("first");
  const service = await createTrialService(first.id, first.email, { planId: TRIAL_PLAN, risk: risk("first") });
  assert.equal(service.status, "ACTIVE");
  assert.equal(service.is_trial, true);
  const daysLeft = (new Date(service.period_ends_at) - Date.now()) / 86_400_000;
  assert.ok(daysLeft > 13.9 && daysLeft <= 14, `deneme 14 gün olmalı, ölçülen: ${daysLeft}`);
  assert.equal(await hasClaimedTrial(first.id), true);
  console.log("✓ deneme hizmeti doğrudan ACTIVE ve is_trial=true açılıyor");

  await assert.rejects(
    () => createTrialService(first.id, first.email, { planId: TRIAL_PLAN, risk: risk("first") }),
    (error) => error instanceof TrialError && error.code === "TRIAL_ALREADY_USED",
  );
  console.log("✓ aynı hesap ikinci kez deneme alamıyor");

  const ineligible = await makeUser("ineligible");
  await assert.rejects(
    () => createTrialService(ineligible.id, ineligible.email, { planId: INELIGIBLE_TRIAL_PLAN, risk: risk("ineligible") }),
    (error) => error instanceof TrialError && error.code === "PLAN_NOT_TRIAL_ELIGIBLE",
  );
  console.log("✓ deneme yalnızca Konteyner Başlangıç paketinde açılıyor");

  // Farklı hesap ama Gmail nokta/+etiket varyasyonuyla AYNI kanonik e-posta.
  const localPart = first.email.split("@")[0];
  const variantEmail = `${localPart}+another@example.invalid`;
  const second = await makeUser("second");
  await assert.rejects(
    () => createTrialService(second.id, variantEmail, { planId: TRIAL_PLAN, risk: risk("second") }),
    (error) => error instanceof TrialError && error.code === "TRIAL_ALREADY_USED",
  );
  console.log("✓ +etiket varyasyonuyla farklı hesaptan ikinci deneme engelleniyor");

  // Geçici e-posta domaini: DB'ye hiç dokunmadan reddedilmeli.
  const third = await makeUser("third");
  await assert.rejects(
    () => createTrialService(third.id, "throwaway@mailinator.com", { planId: TRIAL_PLAN, risk: risk("third") }),
    (error) => error instanceof TrialError && error.code === "EMAIL_DISPOSABLE",
  );
  assert.equal(await hasClaimedTrial(third.id), false, "reddedilen deneme hak yakmamalı");
  console.log("✓ geçici e-posta adresiyle deneme başlatılamıyor");

  // Aynı ağdan hesap çiftliği: varsayılan 30 günlük pencerede ilk üç
  // denemeye izin verilir, dördüncü destek incelemesine yönlendirilir.
  const sharedNetworkRisk = risk("shared-network");
  for (let index = 1; index <= 3; index += 1) {
    const candidate = await makeUser(`network-${index}`);
    await createTrialService(candidate.id, candidate.email, {
      planId: TRIAL_PLAN,
      risk: { ...sharedNetworkRisk, deviceFingerprint: risk(`device-${index}`).deviceFingerprint },
    });
  }
  const blockedCandidate = await makeUser("network-4");
  await assert.rejects(
    () => createTrialService(blockedCandidate.id, blockedCandidate.email, {
      planId: TRIAL_PLAN,
      risk: { ...sharedNetworkRisk, deviceFingerprint: risk("device-4").deviceFingerprint },
    }),
    (error) => error instanceof TrialError && error.code === "TRIAL_RISK_REVIEW",
  );
  assert.equal(await hasClaimedTrial(blockedCandidate.id), false, "risk reddi deneme hakkını yakmamalı");
  console.log("✓ aynı ağdaki seri deneme hesapları sınırlandırılıyor");

  // --- API katmanı: askıya alınan/deneme dolmuş hizmette start/restart -----
  const [deployment] = await owner`
    INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
    VALUES (${service.id}, ${first.id}, 'smoke-app', 'https://github.com/example/app', ${`smoke-${marker}`}, 'STOPPED')
    RETURNING id
  `;

  // Coolify bu ortamda yapılandırılmamış: ACTIVE hizmette engellenmeden
  // geçip yaşam döngüsü katmanının altyapı hatasına düşmesi durum kontrolünü
  // aştığını gösterir.
  await assert.rejects(
    () => controlDeployment(first.id, deployment.id, "start"),
    (error) => error instanceof DeployError && error.code === "RESOURCE_CONTROL_FAILED",
    "ACTIVE hizmette start, durum kontrolünü aşıp Coolify'a ulaşmalı",
  );

  await owner`UPDATE services SET status = 'SUSPENDED' WHERE id = ${service.id}`;

  await assert.rejects(
    () => controlDeployment(first.id, deployment.id, "start"),
    (error) => error instanceof DeployError && error.code === "TRIAL_PAYMENT_REQUIRED",
    "askıdaki deneme hizmetinde start TRIAL_PAYMENT_REQUIRED ile reddedilmeli",
  );
  await assert.rejects(
    () => controlDeployment(first.id, deployment.id, "restart"),
    (error) => error instanceof DeployError && error.code === "TRIAL_PAYMENT_REQUIRED",
  );
  // `stop` hiçbir zaman durum koşuluna takılmamalı — Coolify'a ulaşmaya
  // çalışıp orada (yapılandırılmadığı için) altyapı hatası almalı.
  await assert.rejects(
    () => controlDeployment(first.id, deployment.id, "stop"),
    (error) => error instanceof DeployError && error.code === "RESOURCE_CONTROL_FAILED",
    "stop durum koşuluna takılmamalı",
  );
  console.log("✓ askıya alınmış denemede start/restart TRIAL_PAYMENT_REQUIRED ile durduruluyor, stop serbest");

  await owner`UPDATE services SET status = 'ACTIVE' WHERE id = ${service.id}`;

  // --- cron: deneme vadesi normal vadeden AYRI ve kısa tolerans kullanmalı --
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  const invoice = await invoiceForService(service, {
    planName: "Konteyner Başlangıç — deneme",
    periodStart: twoDaysAgo,
    renewal: true,
    dueDays: 0, // vade = fatura kesim anı = twoDaysAgo demek değil (NOW() baz alınır) ama testte tek ihtiyacımız "geçmişte" olması.
  });
  assert.equal(invoice.status, "UNPAID");

  const trialTargets = await sql`SELECT * FROM trial_services_to_suspend(0)`;
  assert.ok(
    trialTargets.some((row) => row.id === service.id),
    "0 gün toleransla dahi vadesi geçmiş deneme faturası askı listesine düşmeli",
  );

  const normalTargets = await sql`SELECT * FROM billing_services_to_suspend(0)`;
  assert.ok(
    !normalTargets.some((row) => row.id === service.id),
    "deneme hizmeti normal (deneme dışı) askı sorgusuna karışmamalı",
  );
  console.log("✓ deneme hizmeti yalnızca trial_services_to_suspend içinden geçiyor");

  // --- ödeme: deneme bayrağını temizlemeli -----------------------------------
  const [{ invoice_mark_paid: paid }] = await sql`
    SELECT invoice_mark_paid(${invoice.id}, ${"MANUAL"}, ${null}, ${null})
  `;
  assert.equal(paid, true);
  const [paidService] = await owner`SELECT status, is_trial FROM services WHERE id = ${service.id}`;
  assert.equal(paidService.status, "ACTIVE");
  assert.equal(paidService.is_trial, false, "ödeme sonrası artık deneme sayılmamalı");
  console.log("✓ deneme faturası ödenince is_trial=false'a düşüyor");
} finally {
  await owner`UPDATE plans SET trial_days = ${originalTrialDays} WHERE id = ${TRIAL_PLAN}`;
  // Faturalar/ödemeler kullanıcıya RESTRICT ile bağlı (bkz. db/011_invoices.sql)
  // — bilinçli bir güvenlik: mali kayıtlar hesap silinince sessizce kaybolmaz.
  // Test temizliği bu yüzden önce ödeme/fatura, sonra kullanıcı sırasıyla gider.
  await owner`
    DELETE FROM payments WHERE user_id IN (
      SELECT id FROM users WHERE email LIKE ${`${marker}-%`}
    )
  `;
  await owner`
    DELETE FROM invoices WHERE user_id IN (
      SELECT id FROM users WHERE email LIKE ${`${marker}-%`}
    )
  `;
  await owner`DELETE FROM trial_claims WHERE email_canonical LIKE ${`${marker}-%`}`;
  await owner`DELETE FROM users WHERE email LIKE ${`${marker}-%`}`;
  await Promise.all([owner.end(), sql.end(), redisClient.quit()]);
}

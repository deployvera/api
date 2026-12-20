import sql from "../config/db.js";
import crypto from "crypto";
import { requireAuth } from "./session.js";
import { clientIp } from "./rate-limit.js";
import { decrypt } from "../config/crypto.js";
import { checkUnlock, checkReauth, consumeActionReauth } from "./mfa.js";
import * as iyzico from "./iyzico.js";
import { createFullRefund } from "./paddle.js";
import { recordPaddleAdjustment } from "./paddle-transactions.js";
import { requireMobileAdmin, useReadWindow } from "./admin-mobile.js";
import { captureAdminLifecycle } from "./log-archive-capture.js";
import { invalidatePlanCatalog } from "./plan-catalog-cache.js";
import { isTailnetSession } from "./tailnet-auth.js";
import { sendComplimentaryRevokedMail } from "./mailer.js";

/**
 * Yönetici yetkisi.
 *
 * İki karar var, ikisi de bilinçli:
 *
 * 1. Rol JETONDAN OKUNMUYOR, her istekte veritabanına soruluyor. Jetondaki
 *    rol giriş anının fotoğrafı; yetkisi alınan bir yönetici jetonu dolana
 *    kadar (15 dk) yönetici kalırdı. Sıradan bir alan için kabul edilebilir,
 *    yönetici yetkisi için değil. Bedeli istek başına tek bir sorgu.
 *
 * 2. Yetkisiz istek 403 değil 404 alıyor. 403, "burada bir yönetim ucu var
 *    ama sana kapalı" bilgisini doğrular; 404 hiçbir şey söylemez. Panelde
 *    de aynısı: /tiramisu yönetici olmayana yokmuş gibi görünüyor.
 *
 * Yine de şunu net söylemek gerekir: yolun gizli olması güvenlik değil.
 * Asıl sınır buradaki rol denetimi.
 */

/** Rota yokmuş gibi davranan yanıt. Express'in kendi 404'üyle aynı biçimde. */
const notFound = (res) => res.status(404).json({ status: "Not found" });

export function requireAdmin(req, res, next) {
  // Yalnız tam, iptal edilebilir cihaz kimliği; MobileRead bu kapıyı açamaz.
  if (String(req.headers.authorization || "").startsWith("Mobile ")) {
    return requireMobileAdmin(req, res, next);
  }
  requireAuth(req, res, async () => {
    try {
      const [row] = await sql`SELECT auth_user_role(${req.user.id}) AS role`;

      if (row?.role !== "admin") {
        // Başarısız yönetim denemesi kayda değer.
        console.warn(`[admin] yetkisiz erişim denemesi: ${req.user.email} → ${req.originalUrl}`);
        return notFound(res);
      }

      req.admin = { id: req.user.id, email: req.user.email };
      return next();
    } catch (error) {
      console.error("[admin] rol doğrulanamadı:", error.message);
      return res.status(500).json({ status: "Error" });
    }
  }, () => notFound(res));
}

/**
 * Yönetim alanında SALT OKUNUR gezinme: yönetici rolü + açık yönetim kilidi
 * (TOTP, 30 dk) gerekir; kilitsiz panel veri döndürmez. Kilit açıkken
 * kullanıcı/hizmet ayrıntıları ve loglar tekrar şifre istemeden okunur
 * (kurucu kararı: şifre yalnız değişiklikte). Her yazma
 * requireAdminActionReauth ile işleme bağlı kanıt ister.
 * Her okuma denetim kaydına yazılmaya devam eder (logAdmin).
 */
export const requireAdminRead = requireAdminUnlocked;

/**
 * Yazma ve hassas okuma için ikinci kapı: geçerli oturumun ÜSTÜNE taze kod
 * (30 dakikalık yönetim kilidi).
 *
 * Girişteki doğrulama, jetonu çalınan bir yöneticiyi korumaz — jeton
 * zaten "giriş yapılmış" demek. Bu yüzden değiştiren uçlar kısa ömürlü,
 * yalnızca burada geçerli ayrı bir kilit istiyor.
 *
 * Kilitsiz yönetici 403 + ADMIN_UNLOCK_REQUIRED alıyor: panel bu kodu
 * görünce kilit penceresini açıp işlemi kendiliğinden sürdürüyor.
 * Yönetici olmayan requireAdmin'de zaten 404 alıyor; yani 403 yönetim
 * alanının varlığını yalnız doğrulanmış yöneticiye gösteriyor.
 */
export function requireAdminUnlocked(req, res, next) {
  requireAdminUnlockedBase(req, res, () => {
    if (!req.mobileDevice) return next();
    // Cihaz jetonu web panelindeki TOTP kilidinin yerini tek başına tutmaz (panel-API eşdeğerliği):
    // okuma mobil okuma penceresi, yazma cihaz imzalı tek kullanımlık işlem kanıtı ister.
    // Mobil uygulama ikisini de zaten gönderiyor (pencere başlığı / X-Admin-Reauth).
    if (req.method === "GET" || req.method === "HEAD") return mobileReadGate(req, res, next);
    return actionProofGate(req, res, next);
  });
}

/** Kilit kapısının çekirdeği: web için TOTP kilidi; cihaz kimliği üst kapılarda ayrıca denetlenir. */
function requireAdminUnlockedBase(req, res, next) {
  requireAdmin(req, res, async () => {
    // Tailnet oturumu: kimlik her istekte tailscaled'den gelir; ayrı TOTP kilidi istenmez.
    if (req.mobileDevice || isTailnetSession(req)) return next();
    const token = req.headers["x-admin-unlock"];
    let unlocked = false;
    try {
      unlocked = await checkUnlock(req.user.id, token);
    } catch (error) {
      // Kilit deposuna ulaşılamıyorsa kapı AÇILMAZ (kapalı başarısız); yakalanmamış reddedilme süreci de düşürmez.
      console.error("[admin] kilit doğrulanamadı:", error.message);
      return res.status(503).json({ status: "Error", code: "ADMIN_UNLOCK_UNAVAILABLE" });
    }
    if (unlocked) return next();

    console.warn(`[admin] kilitsiz işlem denemesi: ${req.user.email} → ${req.originalUrl}`);
    return res.status(403).json({
      status: "Admin account must unlock the management area first",
      code: "ADMIN_UNLOCK_REQUIRED",
    });
  });
}

/**
 * Kilidin ÜSTÜNE, hassas veri erişimleri ve yazımlar için ayrıca
 * tazelenmiş bir onay ister.
 *
 * Kilit 30 dakika açık kalıyor; o pencerede tarayıcı sekmesi başkasının
 * eline geçerse fiyat değiştirebilir, hizmet kapatabilir, fatura iade
 * edebilirdi. Bu yüzden fiyat/durum/fatura gibi geri dönüşü zor
 * işlemlerde ve kişisel/teknik ayrıntı okumalarında şifre + TOTP ayrıca
 * isteniyor (bkz. /admin/reauth) —
 * 404 değil 401 dönüyor çünkü buraya yalnızca zaten kilidi açmış bir
 * yönetici düşer, gizlenecek bir şey yok, panelin "kod iste" ekranını
 * gösterebilmesi gerekiyor.
 */
export function requireAdminReauth(req, res, next) {
  requireAdminUnlockedBase(req, res, async () => {
    // Cihaz jetonu tek başına kişisel/teknik ayrıntı okumasını açmaz: web ile aynı taze doğrulama
    // (şifre + TOTP) istenir. Mobil yazma işlemleri requireAdminActionReauth ile cihaz imzalı kanıt kullanır.
    // Denetim: admin-mobile-device-token-skips-unlock-and-reauth-on-read-routes.
    const token = req.headers["x-admin-reauth"];
    if (isTailnetSession(req)) return next();
    try {
      if (await checkReauth(req.user.id, token)) return next();
    } catch (error) {
      console.error("[admin] yeniden doğrulama kanıtı denetlenemedi:", error.message);
      return res.status(503).json({ status: "Error", code: "ADMIN_UNLOCK_UNAVAILABLE" });
    }

    return res.status(401).json({ status: "Re-authentication required", code: "REAUTH_REQUIRED" });
  });
}

/**
 * Mobil "okuma penceresi" kapısı (yalnız GET). Web istekleri `webGate` ile aynen devam eder.
 * Cihaz isteğinde: pencere jetonu (X-Admin-Read-Window) cihaza + yöneticiye + süreye bağlı
 * doğrulanır, her okuma sayaçlı denetim kaydına yazılır (ham URL/sorgu yazılmaz, yalnız rota şablonu).
 * Eski kanıt (X-Admin-Reauth, parola+TOTP) yedek olarak kabul edilir. Pencere yazma kapılarında
 * (requireAdminActionReauth/requireAdminReauth) hiç aranmaz: yazma için asla geçerli değildir.
 */
export const requireAdminReadWindow = (webGate) => (req, res, next) =>
  requireAdmin(req, res, async () => {
    if (!req.mobileDevice) return webGate(req, res, next);
    return mobileReadGate(req, res, next);
  });

/** Cihaz isteği için okuma kapısı: yalnız GET; pencere jetonu ya da eski parola+TOTP kanıtı. */
async function mobileReadGate(req, res, next) {
    try {
      const windowRead = req.method === "GET"
        ? await useReadWindow(req, req.headers["x-admin-read-window"]) : null;
      if (windowRead) {
        await logAdmin(req, "MOBILE_READ_WINDOW_READ", {
          targetType: "route", targetId: req.params?.id ?? null,
          detail: { route: req.route?.path ?? null, windowId: windowRead.windowId, reads: windowRead.reads,
            mobileDeviceId: req.mobileDevice.id },
        });
        return next();
      }
      if (req.method === "GET" && await checkReauth(req.user.id, req.headers["x-admin-reauth"])) return next();
    } catch (error) {
      console.error("[admin] okuma penceresi doğrulanamadı:", error.message);
      return res.status(503).json({ status: "Audit logging unavailable", code: "AUDIT_UNAVAILABLE" });
    }
    return res.status(401).json({ status: "Re-authentication required", code: "REAUTH_REQUIRED", readWindow: true });
}

/** İstemci ve Redis'in birebir aynı hedefe bağladığı kanonik işlem kapsamı. */
export function actionScope(req) {
  const path = String(req.originalUrl || req.url || "")
    .split("?", 1)[0]
    .replace(/^\/api(?=\/)/, "");
  return { method: String(req.method || "GET").toUpperCase(), path };
}

/**
 * Para, hesap, hizmet ve altyapı değiştiren işlemlerde genel 5 dakikalık
 * onay kabul edilmez. Kanıt tam HTTP yöntemi + gerçek hedef yoluna bağlıdır,
 * yalnız bir kez kullanılır ve işleme geçmeden önce zorunlu denetim kaydı
 * yazılır. Audit deposu kapalıysa hassas işlem de kapalı kalır.
 */
export function requireAdminActionReauth(req, res, next) {
  requireAdminUnlockedBase(req, res, () => actionProofGate(req, res, next));
}

/** Yönteme + gerçek yola (mobilde gövde özetine) bağlı, tek kullanımlık işlem kanıtı. */
async function actionProofGate(req, res, next) {
    try {
      const scope = actionScope(req);
      // Mobil eşleme parola kanıtına bağlı; tailnet oturumunda da gerçek reauth ister.
      const pairing = scope.method === "POST" && scope.path === "/admin/mobile-devices/pairing";
      if (isTailnetSession(req) && !pairing) {
        await logAdmin(req, "SENSITIVE_ACTION_AUTHORIZED", {
          targetType: "route", targetId: req.params?.id ?? null, detail: scope,
        });
        return next();
      }
      const accepted = await consumeActionReauth(
        req.user.id,
        req.headers["x-admin-reauth"],
        scope.method,
        scope.path,
        req.mobileDevice?.publicKeyPem
          ? crypto.createHash("sha256").update(JSON.stringify(req.body ?? {})).digest("hex")
          : undefined,
      );
      if (!accepted) {
        return res.status(401).json({
          status: "Action-specific re-authentication required",
          code: "REAUTH_REQUIRED",
        });
      }

      if (scope.method === "POST" && scope.path === "/admin/mobile-devices/pairing" && !req.mobileDevice) {
        if (typeof accepted !== "string") {
          return res.status(401).json({ status: "Fresh pairing approval required", code: "REAUTH_REQUIRED" });
        }
        req.pairingCredential = accepted;
      }

      await logAdmin(req, "SENSITIVE_ACTION_AUTHORIZED", {
        targetType: "route",
        targetId: req.params?.id ?? null,
        detail: { ...scope, ...(req.mobileDevice ? { mobileDeviceId: req.mobileDevice.id } : {}) },
      });
      return next();
    } catch (error) {
      console.error("[admin] hassas işlem denetim kaydı yazılamadı:", error.message);
      return res.status(503).json({
        status: "Audit logging unavailable",
        code: "AUDIT_UNAVAILABLE",
      });
    }
}

/**
 * Yönetici işlemini kayda geçirir.
 *
 * Kayıt silinemez (tabloya DELETE yetkisi yok). Kişisel veri görüntüleme
 * de kaydediliyor: KVKK açısından "kim kimin kimlik bilgisine baktı"
 * sorusunun cevabı olmalı.
 */
export async function logAdmin(req, action, { targetType, targetId, detail: given } = {}) {
  // Tailnet oturumundaki her yönetim kaydı işaretlenir.
  const detail = isTailnetSession(req) ? { ...given, auth_method: req.authMethod } : given;
  await sql`
    SELECT admin_log(
      ${req.admin.id}, ${action}, ${targetType ?? null}, ${targetId ?? null},
      ${detail ? JSON.stringify(detail) : null}::text::jsonb, ${clientIp(req)}
    )
  `;
  // Hukuki arşiv: dağıtım/hizmet/hesap durumu işlemleri 1 yıllık zincirli kayda da yansır.
  void captureAdminLifecycle(req, action, { targetType, targetId, detail }, clientIp(req));
}

export const counts = async () => {
  const [[row], [eur]] = await Promise.all([sql`SELECT * FROM admin_counts()`, sql`SELECT * FROM admin_eur_invoice_totals()`]);
  return {...row,...eur};
};

export const listUsers = ({ limit = 50, offset = 0, search = null, scope = "VERIFIED" } = {}) =>
  sql`SELECT * FROM admin_list_users(${limit}, ${offset}, ${search}, ${scope})`;

export async function listUsersGeoMap(adminId, userIds = []) {
  const ids = Array.isArray(userIds) ? userIds.filter(Boolean) : [];
  if (!adminId || ids.length === 0) return new Map();
  const rows = await sql`SELECT * FROM admin_users_geo_map(${adminId}, ${sql.array(ids, 2950)})`;
  return new Map(rows.map((r) => [r.user_id, r]));
}

export async function getUserGeoDetail(adminId, userId) {
  if (!adminId || !userId) return null;
  const [row] = await sql`SELECT admin_user_geo_detail(${adminId}, ${userId}) AS detail`;
  return row?.detail ?? null;
}

export async function audienceReport(adminId, days = 30) {
  const [row] = await sql`SELECT admin_audience_report(${adminId}, ${days}) AS report`;
  return row?.report ?? { days, summary: {}, byCountry: [], byCity: [], bySource: [], recentRegistrations: [], recentRequests: [], projectTraffic: [] };
}

export async function deploymentTrafficReport(adminId, days = 30, deploymentId = null) {
  const [row] = await sql`SELECT admin_deployment_traffic_report(${adminId}, ${days}, ${deploymentId}::uuid) AS report`;
  return row?.report ?? { days, projects: [] };
}

export async function designPartnerPilotStatus() {
  const [row] = await sql`SELECT * FROM design_partner_pilot_status()`;
  return row ?? { total: 3, claimed: 0, remaining: 3 };
}

export const listDesignPartnerPilots = () =>
  sql`SELECT * FROM admin_list_design_partner_pilots()`;

export async function grantDesignPartnerPilot(adminId, userId, input) {
  const [row] = await sql`
    SELECT admin_grant_design_partner_pilot(
      ${adminId}, ${userId}, ${input.projectName}, ${input.repoUrl},
      ${input.stack ?? null}, ${input.targetLaunchDate ?? null}::date
    ) AS result
  `;
  return row?.result;
}

/**
 * Tek kullanıcı. Kimlik/vergi numarası rutin yönetici yanıtına eklenmez.
 * Yalnız hukuki talep açıklaması alan, ayrıca denetlenen disclosure ucunun
 * açıkça istemesi hâlinde çözülür.
 */
export async function getUser(userId, { includeSensitiveIdentity = false } = {}) {
  const [user] = await sql`SELECT * FROM admin_get_user(${userId})`;
  if (!user) return undefined;

  return {
    ...user,
    phone: decrypt(user.phone, "users.phone"),
    address: decrypt(user.address, "users.address"),
    social_security_number: includeSensitiveIdentity
      ? decrypt(user.social_security_number, "users.social_security_number")
      : null,
    has_identity_record: Boolean(user.social_security_number),
  };
}

export async function getUserWorkspace(userId) {
  const [row] = await sql`SELECT admin_user_workspace(${userId}) AS workspace`;
  return row?.workspace ?? {
    services: [], deployments: [], invoices: [], payments: [],
    payment_attempts: [], logins: [], tickets: [],
  };
}

export async function getDeploymentOwner(deploymentId) {
  const [row] = await sql`SELECT admin_get_deployment_owner(${deploymentId}) AS user_id`;
  return row?.user_id;
}

export async function setUserStatus(userId, status) {
  const [{ admin_set_user_status: ok }] = await sql`
    SELECT admin_set_user_status(${userId}, ${status})
  `;
  return ok;
}

function normalizeAuditDetail(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return null;

  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // Some PostgreSQL/proxy combinations return jsonb as text. Invalid text is
    // deliberately discarded instead of leaking a broken value to clients.
    return null;
  }
}

export const listAudit = async (limit = 100) => {
  const rows = await sql`SELECT * FROM admin_list_audit(${limit})`;
  return rows.map((row) => ({ ...row, detail: normalizeAuditDetail(row.detail) }));
};

export const listActivity = async (limit = 200, { excludeActor = null, offset = 0, source = null, success = null, search = null } = {}) => {
  const rows = await sql`SELECT * FROM admin_list_activity_page(${limit}, ${excludeActor}, ${offset}, ${source}, ${success}, ${search})`;
  return rows.map((row) => ({ ...row, detail: normalizeAuditDetail(row.detail) }));
};

// --- raporlar ---
//
// Hepsi SECURITY DEFINER fonksiyonlar üzerinden: uygulama rolü tablolara
// doğrudan erişemiyor, RLS de "yalnızca kendi satırın" diyor. Yetki
// kontrolü uçlarda (requireAdminUnlocked).

export const listServices = ({ limit = 100, offset = 0, status = null } = {}) =>
  sql`SELECT * FROM admin_list_services(${limit}, ${offset}, ${status})`;

export const listDeployments = async ({ limit = 100, offset = 0, liveOnly = false } = {}) => {
  const rows = await sql`SELECT * FROM admin_list_deployments(${limit}, ${offset}, ${liveOnly})`;
  if (!rows.length) return rows;
  const states = await sql`SELECT * FROM admin_deployment_release_evidence(${rows.map(row => row.id)}::uuid[])`;
  const evidence = new Map(states.map(row => [row.id, row.latest_build]));
  return rows.map(row => ({ ...row, latest_build: evidence.get(row.id) ?? null }));
};

/** Platform tabanı p_days günden eski Nixpacks dağıtımları (yönetici notu; yeniden dağıtım kararı sahibindedir). */
export const listStalePlatformBases = (days = 14) => sql`SELECT * FROM admin_stale_platform_bases(${Math.min(365, Math.max(1, Math.trunc(Number(days)) || 14))})`;

export const listDatabases = () => sql`SELECT * FROM admin_database_inventory()`;

export const listInvoices = ({ limit = 100, offset = 0, status = null } = {}) =>
  sql`SELECT * FROM admin_list_invoices(${limit}, ${offset}, ${status})`;

export const revenueMonths = (months = 12) =>
  sql`SELECT * FROM admin_revenue_months_net(${months})`;

export async function getInvoice(invoiceId) {
  const [invoice] = await sql`SELECT * FROM admin_get_invoice(${invoiceId})`;
  return invoice ?? null;
}

// --- paket / hizmet / fatura yönetimi ---

export const listPlansAll = () => sql`SELECT * FROM admin_list_plans()`;

export async function updatePlan(planId, input) {
  for(const key of ["monthlyPriceEur","yearlyPriceEur"]) if(input[key]!=null && (typeof input[key]!=="number" || !Number.isFinite(input[key]) || input[key]<0)) throw new Error("Invalid EUR price");
  try {
  return await sql.begin(async tx => {
  const [plan] = await tx`
    SELECT * FROM admin_update_plan(
      ${planId}, ${input.monthlyPrice}, ${input.yearlyPrice},
      ${input.monthlyPriceUsd}, ${input.yearlyPriceUsd}, ${input.active},
      ${input.cpuLimit ?? null}, ${input.memoryMb ?? null}, ${input.diskGb ?? null},
      ${input.appQuota ?? null}
    )
  `;
  if (Object.hasOwn(input,"monthlyPriceEur") || Object.hasOwn(input,"yearlyPriceEur")) {
    const [updated] = await tx`SELECT * FROM admin_set_plan_eur(${planId},${Object.hasOwn(input,"monthlyPriceEur")?input.monthlyPriceEur:plan.monthly_price_eur},${Object.hasOwn(input,"yearlyPriceEur")?input.yearlyPriceEur:plan.yearly_price_eur})`;
    return updated;
  }
  return plan;
  });
  } finally {
    // Katalog önbelleği: yazı işlemi bittikten (commit ya da hata) sonra düşer; hatada gereksiz ama zararsız.
    invalidatePlanCatalog();
  }
}

export async function setPlanPaddle(adminId, planId, { productId = null, monthlyPriceId = null, yearlyPriceId = null } = {}) {
  try {
    const [plan] = await sql`
      SELECT * FROM admin_set_plan_paddle(
        ${adminId}, ${planId}, ${productId}, ${monthlyPriceId}, ${yearlyPriceId}
      )
    `;
    return plan;
  } finally {
    invalidatePlanCatalog();
  }
}

export async function setServiceStatus(serviceId, status) {
  const [service] = await sql`SELECT * FROM admin_set_service_status(${serviceId}, ${status})`;
  return service;
}

/**
 * Ücretsiz hizmeti 30 gün bildirimle geri alır (hemen durdurmaz). Müşteriye tek e-posta gider; ikinci geri alma ne tarihi uzatır
 * ne yeniden e-posta yollar. Gönderilemezse e-posta hakkı geri verilir, geri alma yeniden denenebilir.
 */
export async function revokeComplimentaryService(adminId, serviceId) {
  const [service] = await sql`SELECT * FROM admin_revoke_complimentary_service(${adminId}, ${serviceId})`;
  const [claim] = await sql`SELECT * FROM complimentary_revoke_claim_notice(${serviceId})`;
  let notified = false;
  if (claim?.user_email) {
    try {
      const result = await sendComplimentaryRevokedMail({
        to: claim.user_email,
        service: { id: service.id, label: service.label || service.plan_id },
        endsAt: service.period_ends_at,
      });
      notified = result?.delivered === true;
    } catch (error) {
      console.error(`[admin] ücretsiz hizmet geri alma e-postası gönderilemedi (hizmet ${serviceId}): ${error.message}`);
    }
    if (!notified) await sql`SELECT complimentary_revoke_release_notice(${serviceId})`;
  }
  return { service, notified };
}

export async function cancelInvoice(invoiceId) {
  const [invoice] = await sql`SELECT * FROM admin_cancel_invoice(${invoiceId})`;
  return invoice;
}

export async function markInvoicePaid(adminId, invoiceId, reference) {
  const [invoice] = await sql`
    SELECT * FROM admin_mark_invoice_paid(${adminId}, ${invoiceId}, ${reference})
  `;
  return invoice;
}

export async function markInvoiceUnpaid(adminId, invoiceId, reason) {
  const [invoice] = await sql`SELECT * FROM admin_mark_invoice_unpaid(${adminId}, ${invoiceId}, ${reason})`;
  return invoice;
}

export async function grantComplimentaryService(adminId, userId, input) {
  const [service] = await sql`
    SELECT * FROM admin_grant_complimentary_service(
      ${adminId}, ${userId}, ${input.planId}, ${input.label ?? null}, ${input.duration}, ${input.amount ?? null}
    )
  `;
  return service;
}

/**
 * Ödenmiş bir faturayı iade eder.
 *
 * Gerçek para Iyzico'daysa ÖNCE sağlayıcıdan iade alınır, ancak O
 * başarılıysa yerel fatura REFUNDED yapılır — sağlayıcı reddederse yerel
 * kayıt dokunulmadan kalır (bkz. PROJECT_STATUS.md Iyzico bölümü, madde 6).
 * Fatura durumu PAID DEĞİLSE hiç denenmeden çıkılıyor: aksi hâlde aynı
 * faturayı iki kez "iade et"e tıklayan bir yönetici, DB'nin ikinci
 * denemeyi reddetmesinden ÖNCE Iyzico'ya ikinci (gerçek) bir iade isteği
 * gönderebilirdi.
 */
export async function refundInvoice(invoiceId, { ip, reason } = {}) {
  const [invoice] = await sql`SELECT * FROM admin_get_invoice(${invoiceId})`;
  if (!invoice) throw new Error("fatura bulunamadı");
  if (invoice.status !== "PAID") throw new Error("fatura PAID değil");

  // Paddle ile ödenen fatura: iade Paddle API'sinden açılır. Fatura, Paddle onaylayınca (webhook/senkron) kapanır;
  // burada yerelde REFUNDED yapmak parayı iade etmeden faturayı kapatırdı.
  const [paddleRef] = await sql`SELECT admin_invoice_paddle_transaction(${invoiceId}) AS txn`;
  if (paddleRef?.txn) {
    const adjustment = await createFullRefund(paddleRef.txn, reason);
    const outcome = await recordPaddleAdjustment(adjustment);
    const [current] = await sql`SELECT * FROM admin_get_invoice(${invoiceId})`;
    return { ...current, refund_status: adjustment?.status ?? "pending_approval", refund_outcome: outcome, paddle_adjustment_id: adjustment?.id ?? null };
  }

  const [attempt] = await sql`SELECT * FROM payment_attempt_for_invoice(${invoiceId})`;
  if (attempt?.iyzico_transaction_id) {
    await iyzico.refundPayment({
      paymentTransactionId: attempt.iyzico_transaction_id,
      price: attempt.amount,
      currency: attempt.currency,
      ip,
      conversationId: crypto.randomUUID(),
    });
  }

  const [refunded] = await sql`SELECT * FROM admin_refund_invoice(${invoiceId})`;
  return { ...refunded, refund_status: "approved" };
}

export const listLogins = ({ limit = 100, offset = 0, successOnly = false } = {}) =>
  sql`SELECT * FROM admin_list_logins(${limit}, ${offset}, ${successOnly})`;

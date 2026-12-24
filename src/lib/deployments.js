import { derivePhases } from "./deploy-phases.js";
import { cachedCommitStatus } from "./commit-status-cache.js";
import { snapshotLinkedResourceMoves, moveLinkedResources, linkedResourceMovesVerified } from "./linked-resource-move.js";
import { environmentScope, validateDatabaseProtocol } from "./environment-scope.js";
import {authenticatedResourceActor,isTokenRequest} from "./shared-service-context.js";
import {giteaTargetMatchesSignedRepository} from "./gitea-deploy-webhook.js";
import {assertActorRepositoryAccess} from "./source-actor-access.js";
import {previewCredentials,PreviewAuthError} from "./preview-auth.js";
import { deploymentNetworkMetadata } from "./service-network.js";
import { applyPublicDomainChange } from "./coolify-drift-write.js";
import { deriveFqdnState, publicDomainChange, internalStaleCustomDomain } from "./coolify-reconcile.js";
import { validateInitialEnv } from "./initial-env.js";
import { buildFailureDiagnosis, isPlatformSourceAccessFailure } from "./build-failure-diagnosis.js";
import { sourceAccessRetryStep } from "./source-access-retry.js";
import { runtimeFailureConfirmed } from "./runtime-failure-confirmation.js";
import { buildTrigger } from "./build-trigger.js";
import { buildTriggerSources } from "./build-trigger-store.js";
import crypto from "crypto";
import { internalDefaultAppDomain, internalShortUrlsEnabled } from "./internal-app-host.js";
import { withUser } from "./db-context.js";
import { findService, listDeployments } from "./services.js";
import { releaseEvidence } from "./release-evidence.js";
import { createShadowTrigger } from "./engine-shadow.js";
import {
  STOP_SNAPSHOT_WAIT, captureBeforeRemoval, captureDeploymentEvent, captureRuntimeSnapshot, captureTerminalBuilds, archivedEngineBuilds,
} from "./log-archive-capture.js";
import { commitRelation } from "./commit-relation.js";
import { commitSourceError } from "./commit-status-error.js";
import * as coolify from "./coolify.js";
import * as runtime from "./runtime.js";
import { isEngine, runtimeOf } from "./runtime.js";
import { syncEngineDatabasePool } from "./engine-databases.js";
import { engineRuntimeEnabled, mapEngineStatus, rawBuildsFrom, isEngineBuildId, releaseIdOf, buildIdOf, engineEnvValue } from "./engine-runtime.js";
import { switchRuntime, defaultDeps as runtimeSwitchDeps } from "./runtime-switch.js";
import { makeReadinessReport } from "./runtime-readiness.js";
import { DEFAULT_BASE_DIRECTORY, DEFAULT_DOCKERFILE_LOCATION, normalizeSourceLocation, SourceLocationError } from "./source-location.js";
import * as github from "./github.js";
import * as gitlab from "./gitlab.js";
import * as codeberg from "./codeberg.js";
import * as gitea from "./gitea.js";
import * as giteaOAuth from "./gitea-oauth.js";
import * as zipUploads from "./zip-upload.js";
import { ZipError } from "./zip-archive.js";
import { sanitizeBuildLog } from "./build-log-sanitizer.js";
import redisClient from "../config/redis.js";
import { makeHoldLookup } from "./migration-hold.js";
import sql from "../config/db.js";
import { sendAdminDeploymentFailureMail, sendDeploymentFailureMail, sendAdminOperationalErrorMail } from "./mailer.js";
import { checkPushBuildCap, parsePushBuildCap, PUSH_RATE_LIMITED_ACTION, PUSH_RATE_LIMITED_EVENT_INTERVAL_S, PUSH_RATE_LIMITED_ADMIN_ALERT_TTL_S } from "./push-build-cap.js";
import {
  CustomDomainError,
  buildCustomDomainRecords,
  checkCustomDomainRouting,
  customDomainUrls,
  isLikelyApex,
  normalizeCustomDomain,
  verifyCustomDomainDns,
  verifyCustomDomainOwnership,
} from "./custom-domains.js";
import { findInheritedAccountDomain, listVerifiedAccountDomains } from "./account-domain-store.js";
import { defaultSubdomainLabel, deploymentLabelSource } from "./account-domain-core.js";
import { recordMarketingEvent } from "./marketing.js";
import { notifyProjectLive } from "./project-live-notification.js";
import { recordServerJourney } from "./product-journey.js";
import { lifecycleTargets } from "./deployment-lifecycle.js";
import { deploymentHistoryContainsCommit } from "./github-deploy-webhook.js";
import {
  BUILD_LIMIT_ENV_KEYS,
  deploymentResourceShare,
  serviceCgroupParent,
  serviceResourcePoolActive,
  serviceResourcePoolMutationsBlocked,
} from "./deployment-resources.js";
import {
  configuredRepositoryOrigin,
  internalGiteaCloneUrl,
  normalizeRepositoryUrl,
  repositoryCloneUrl,
} from "./repository-url.js";
import { internalMode } from "./internal-mode.js";
import { lsRemotePublic, PublicGitError } from "./public-git.js";
import { isNoopStatusChange } from "./status-noop.js";
import { createStableSyncGate } from "./monitor-sync-gate.js";
import { abuseFlaggedForAdminMail, CONTAINED_ERROR_RE } from "./abuse-signals/process-signatures.js";
import { firstBuildFailureCode, firstBuildNeedsReason } from "./first-build.js";
import { createCommitStatusCache } from "./commit-status-cache.js";
import { commitMatches, selectRollbackOptions, ROLLBACK_PREVIOUS, previousKnownGoodBuild } from "./rollback-target.js";
import { autoDeployToggleBlock, creationPlanFeatures, FREE_PLAN_ID, isValidPort, legacyAutoDeployRestorable, paidFeaturesInUse, ParityError } from "./panel-parity.js";
import { domainRestartAction, shouldRunPendingDomainRestart } from "./domain-restart.js";
import { holdPushIfStopped } from "./user-stop.js";
import { composeDeploymentsEnabled, composeFileFromLocation, composeLocationFor, validateComposeSource, ComposeRejectedError } from "./compose-guard.js";

// Railpack göç yayınlarının başarısızları listeden düşülür (migration-hold.js): müşteriye hata e-postası/paneli gitmez.
coolify.setMigrationHoldLookup(makeHoldLookup(redisClient));

/**
 * Dağıtım sağlama: müşterinin git deposundan çalışan bir konteynere.
 *
 * Akış bilinçli olarak "önce bizde kayıt, sonra Coolify" değil, tersi:
 * Coolify'da uygulama oluşturulur, dönen kimlikle bizim satır yazılır.
 * Tersini yapsaydık Coolify çağrısı patladığında bizde karşılığı olmayan
 * bir dağıtım satırı kalırdı; bu sırada ise en kötü ihtimalle Coolify'da
 * sahipsiz bir uygulama kalır ve onu temizlemek mümkün (aşağıda yapılıyor).
 */

// Kullanıcının sağladığı Compose dosyası host network, privileged veya host
// bind mount tanımlayabilir. Bu çok kiracılı düğümde güvenli bir sınır değil;
// bu yüzden dockercompose YALNIZ COMPOSE_DEPLOYMENTS_ENABLED=true iken ve her
// deploy'dan önce izin listeli doğrulayıcıdan geçerek açılır (compose-guard.js).
// Varsayılan KAPALI.
const BUILD_PACKS = new Set(["nixpacks", "dockerfile", "static", "railpack", ...(composeDeploymentsEnabled() ? ["dockercompose"] : [])]);
const STATIC_BUILD_PACKS = new Set(["nixpacks", "railpack"]);
// Otomatik derleyiciler; Dockerfile/Compose sürüm ve komutları kendi dosyalarından alır.
const AUTO_BUILD_PACKS = STATIC_BUILD_PACKS;
// Railpack belgeleri RAILPACK_NODE_VERSION ve RAILPACK_PYTHON_VERSION'ı doğrular; PHP için sürüm değişkeni yok (composer.json okunur).
const VERSION_ENV_KEYS = { nixpacks: { node: "NIXPACKS_NODE_VERSION", python: "NIXPACKS_PYTHON_VERSION" }, railpack: { node: "RAILPACK_NODE_VERSION", python: "RAILPACK_PYTHON_VERSION" } };
const versionEnvKey = (buildPack, language) => VERSION_ENV_KEYS[buildPack]?.[language];
const TRANSITIONAL = new Set(["QUEUED", "BUILDING", "STARTING"]);
const BUILD_SLOT_TTL_SECONDS = 2 * 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Coolify deployment_uuid değerleri nanoid benzeri güvenli kimliklerdir.
// Route parametresini doğrudan Coolify API yoluna eklemeden önce daraltırız.
const COOLIFY_BUILD_ID = /^[a-z0-9_-]{6,100}$/i;

const buildSlotKey = (userId) => `deploy:build-slot:${userId}`;
const customDomainChallengeKey = (userId, deploymentId) =>
  `custom-domain:challenge:${userId}:${deploymentId}`;
const sourceRetryKey = (deploymentId, buildId) =>
  `deploy:source-retry:${deploymentId}:${buildId}`;
const sourcePlatformRetryKey = (deploymentId, buildId) =>
  `deploy:source-platform-retry:${deploymentId}:${buildId}`;
const CUSTOM_DOMAIN_CHALLENGE_TTL_SECONDS = 30 * 60;
const SOURCE_RETRY_TTL_SECONDS = 7 * 24 * 60 * 60;

async function acquireBuildSlot(userId, deploymentId) {
  let acquired;
  try {
    acquired = await redisClient.set(buildSlotKey(userId), String(deploymentId), {
      NX: true,
      EX: BUILD_SLOT_TTL_SECONDS,
    });
  } catch (error) {
    console.error("[deploy] build kilidi alınamadı:", error);
    throw new DeployError(
      "BUILD_GUARD_UNAVAILABLE",
      "Dağıtım güvenlik denetimi şu anda kullanılamıyor; lütfen tekrar deneyin",
    );
  }

  if (acquired !== "OK") {
    throw new DeployError(
      "BUILD_IN_PROGRESS",
      "Hesabınızda başka bir derleme sürüyor; tamamlanınca tekrar deneyin",
    );
  }
}

async function releaseBuildSlot(userId, deploymentId) {
  const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end
    return 0
  `;
  await redisClient.eval(script, {
    keys: [buildSlotKey(userId)],
    arguments: [String(deploymentId)],
  }).catch((error) => console.warn(`[deploy] build kilidi bırakılamadı: ${error.message}`));
}

const rateLimitDetails = (error) => error?.code === "GITHUB_RATE_LIMITED" && Number.isFinite(error.retryAfterSeconds)
  ? { retryAfterSeconds: error.retryAfterSeconds, reason: error.reason ?? "github" } : undefined;

export class DeployError extends Error {
  /** details: yalnız GITHUB_RATE_LIMITED için { retryAfterSeconds, reason } (panel "X dakika sonra" der). */
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (Array.isArray(details?.issues)) this.issues = details.issues;
    if (details?.retryAfterSeconds) {
      this.retryAfterSeconds = details.retryAfterSeconds;
      this.reason = details.reason ?? null;
    }
  }
}


export { repositoryCloneUrl };

// Coolify katmanındaki Compose kapısı sahip/kaynak bilgisini buradan alır (tetikleyiciler
// kullanıcı bağlamı olmadan çalışır; dar SECURITY DEFINER işlevi, bkz. db/141).
coolify.setComposeContextResolver(async (appUuid) => {
  const [row] = await sql`SELECT * FROM compose_deployment_context(${appUuid})`;
  return row ? { id: row.deployment_id, user_id: row.user_id, source_provider: row.source_provider, repo_url: row.repo_url, branch: row.branch } : null;
});
coolify.setRiskContextResolver(async (appUuid) => {
  const [row] = await sql`SELECT * FROM deployment_risk_context(${appUuid})`;
  return row ?? null;
});

export function normalizeCreationBuildPack(value, { php = false } = {}) {
  // Yeni projede Nixpacks seçilemez: istek (ya da varsayılan) Railpack'e çevrilir. İstisna: PHP sürümü yalnız Nixpacks'te var.
  if (value === undefined || value === "nixpacks") return php ? "nixpacks" : "railpack";
  if (!BUILD_PACKS.has(value)) {
    throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Seçilen derleme yöntemi desteklenmiyor; başka bir yönteme otomatik çevrilmedi");
  }
  return value;
}

async function internalGiteaAllowed(userId) {
  if (internalMode()) return true;
  const [result] = await sql`SELECT internal_gitea_user_allowed(${userId}::uuid) AS allowed`;
  return result?.allowed === true;
}

export async function internalGiteaConnectorAllowed(userId) {
  return internalGiteaAllowed(userId);
}

/**
 * Depo adresi Coolify üzerinden `git clone`'a gidiyor. Çok kiracılı mevcut
 * ürün yalnız yapılandırılmış sağlayıcıları destekliyor; keyfi bir hosta izin
 * vermek Coolify worker'ını iç ağa karşı SSRF/port tarama aracına çevirirdi.
 */
export function normalizeRepoUrl(input) {
  return normalizeRepositoryUrl(input, {
    gitlabHost: gitlab.host(),
    errorFactory: (code, message) => new DeployError(code, message),
    // Internal kurulumunda herkese açık herhangi bir http(s) Git sunucusu (ls-remote ile doğrulanır).
    allowAnyHost: internalMode(),
  });
}

function normalizeBranch(input) {
  const branch = String(input || "main").trim().slice(0, 100);
  if (
    !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch) ||
    branch.includes("..") || branch.includes("//") ||
    branch.endsWith("/") || branch.endsWith(".")
  ) {
    throw new DeployError("BRANCH_INVALID", "Git branch adı geçersiz");
  }
  return branch;
}

function normalizeDeploymentName(input) {
  const name = String(input || "").trim().normalize("NFC");
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new DeployError("DEPLOYMENT_NAME_INVALID", "Proje adı 1-80 karakter olmalı");
  }
  return name;
}

/** DNS etiketi olarak güvenli, çakışmayan bir ad üretir. */
export function buildSlug(name) {
  const base =
    String(name || "app")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "app";

  // Rastgele son ek: aynı adı iki müşteri de kullanabilsin ve adres
  // tahmin edilemesin.
  return `${base}-${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * Coolify publish directory: depo kökünden başlayan dar, göreli bir yol.
 *
 * Depo kökü (`/`, `/.`) özel depolarda bilinçli olarak reddedilir: Nginx bu
 * durumda README, yapılandırma ve sızmış gizli dosyalar dahil deponun tamamını
 * sunar. Derleme adımı olmayan düz HTML siteleri dosyalarını `/public` gibi bir
 * alt klasöre taşımalı ya da Dockerfile kullanmalıdır. Herkese açık depoda
 * (`allowRoot`) içerik zaten herkese açıktır ve depo çoğu zaman kullanıcının
 * değildir (klasör düzeni değiştirilemez); bu yüzden kök serbesttir.
 */
export function normalizePublishDirectory(input, { allowRoot = false } = {}) {
  const value = String(input || "/dist").trim();
  // "/public/" ile "/public" aynı klasördür; sondaki eğik çizgiyi at.
  const normalized = `/${value.replace(/^\/+/, "").replace(/\/+$/, "")}`;
  if (allowRoot && normalized.split("/").slice(1).every((segment) => segment === "" || segment === ".")) return "/";
  if (
    normalized.length > 200 ||
    normalized.includes("..") ||
    !/^\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+$/i.test(normalized) ||
    normalized.split("/").slice(1).some((segment) => /^\.+$/.test(segment))
  ) {
    throw new DeployError(
      "PUBLISH_DIRECTORY_INVALID",
      "Yayın klasörü /dist veya /public gibi depo kökünden başlayan bir alt klasör olmalı; depo kökü (/) yayınlanamaz. Derleme adımı olmayan HTML sitesi için dosyaları /public klasörüne taşıyın veya Dockerfile kullanın",
    );
  }
  return normalized;
}

/**
 * Derleme dizini ve Dockerfile yolu: yalnız verilen alanlar döner (source-location.js).
 * Varsayılan dışı bir konum, SOURCE_LOCATION_ENABLED=true olmadan kabul edilmez:
 * deponun içindeki sembolik bağlantılı bir dizinin derleme ana makinesinde nereye
 * çözüldüğü canlıda doğrulanana kadar özellik kapalı gelir.
 */
function sourceLocationFor(input, buildPack) {
  let location;
  try {
    location = normalizeSourceLocation(input, buildPack);
  } catch (error) {
    if (error instanceof SourceLocationError) throw new DeployError(error.code, error.message);
    throw error;
  }
  const custom = (location.baseDirectory !== undefined && location.baseDirectory !== DEFAULT_BASE_DIRECTORY) ||
    (location.dockerfileLocation !== undefined && location.dockerfileLocation !== DEFAULT_DOCKERFILE_LOCATION);
  if (custom && process.env.SOURCE_LOCATION_ENABLED !== "true") {
    throw new DeployError("SOURCE_LOCATION_DISABLED", "Derleme dizini ve Dockerfile yolu bu sunucuda henüz etkin değil");
  }
  return location;
}

/**
 * Panel ayar nesnesinin tamamını geri gönderir. Sağlayıcıda zaten kayıtlı olan
 * konum (örneğin Coolify panelinden girilmiş) değişmediyse doğrulama dışı bırakılır;
 * böylece ilgisiz bir ayar (port gibi) o yüzden reddedilmez.
 */
function withoutUnchangedSourceLocation(input, before) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const next = { ...input };
  for (const key of ["baseDirectory", "dockerfileLocation"]) {
    if (next[key] !== undefined && next[key] === before?.[key]) delete next[key];
  }
  return next;
}

function normalizeNodeVersion(input) {
  if (input === undefined || input === null || input === "auto") return null;
  const version = String(input).trim();
  if (!["20", "22"].includes(version)) {
    throw new DeployError("NODE_VERSION_INVALID", "Node.js sürümü otomatik, 20 veya 22 olmalı");
  }
  return version;
}

function normalizePhpVersion(input) {
  if (input === undefined || input === null || input === "auto") return null;
  if (!["8.2", "8.3", "8.4"].includes(input)) {
    throw new DeployError("PHP_VERSION_INVALID", "PHP sürümü otomatik, 8.2, 8.3 veya 8.4 olmalı");
  }
  return input;
}

function normalizePythonVersion(input) {
  if (input === undefined || input === null || input === "auto") return null;
  const version = String(input).trim();
  if (!["3.10", "3.11", "3.12", "3.13"].includes(version)) {
    throw new DeployError("PYTHON_VERSION_INVALID", "Python sürümü otomatik, 3.10, 3.11, 3.12 veya 3.13 olmalı");
  }
  return version;
}

function normalizeBuildCommand(input, field) {
  if (input === undefined || input === null || input === "") return null;
  if (typeof input !== "string" || input.length > 2000 || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new DeployError("BUILD_COMMAND_INVALID", "Build komutları tek satırda ve en fazla 2000 karakter olmalı");
  }
  return input.trim() || null;
}

const SERVICE_MUTATION_LOCK_TTL_SECONDS = 20 * 60;
const serviceMutationKey = (serviceId) => `deploy:service-mutation:${serviceId}`;

async function acquireServiceMutationLocks(serviceIds, exceptMoveId = null) {
  const token = crypto.randomBytes(24).toString("base64url");
  const acquired = [];
  try {
    for (const serviceId of [...new Set(serviceIds)].sort()) {
      const ok = await redisClient.set(serviceMutationKey(serviceId), token, {
        NX: true,
        EX: SERVICE_MUTATION_LOCK_TTL_SECONDS,
      });
      if (ok !== "OK") {
        throw new DeployError(
          "SERVICE_BUSY",
          "Bu hizmette başka bir kaynak işlemi sürüyor; lütfen biraz sonra tekrar deneyin",
        );
      }
      acquired.push(serviceId);
    }
    const [pending] = await sql`SELECT deployment_resource_move_busy(${serviceIds}::uuid[], ${exceptMoveId}::uuid) AS busy`;
    if (pending?.busy) throw new DeployError("SERVICE_BUSY", "Hizmet taşıması doğrulanıyor; lütfen tamamlanmasını bekleyin");
  } catch (error) {
    await releaseServiceMutationLocks(acquired, token);
    if (error instanceof DeployError) throw error;
    console.error("[deploy] hizmet kaynak kilidi alınamadı:", error);
    throw new DeployError(
      "RESOURCE_GUARD_UNAVAILABLE",
      "Kaynak güvenlik denetimi şu anda kullanılamıyor; lütfen tekrar deneyin",
    );
  }
  return { token, serviceIds: acquired };
}

async function releaseServiceMutationLocks(serviceIds, token) {
  const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end
    return 0
  `;
  await Promise.all(serviceIds.map((serviceId) =>
    redisClient.eval(script, {
      keys: [serviceMutationKey(serviceId)],
      arguments: [token],
    }).catch((error) => console.warn(`[deploy] hizmet kilidi bırakılamadı: ${error.message}`)),
  ));
}

/**
 * Coolify çağrısından önce DB'de geçici yer ayır. Service satırı kilidi,
 * farklı API replikaları ve connector işlemleri arasındaki kota yarışını da
 * kapatır; Redis kilidi ise uzun süren dış çağrıları/rebalance'ı sıralar.
 */
async function reserveCapacity(userId, service) {
  return withUser(userId, async (tx) => {
    const [locked] = await tx`
      SELECT id, app_quota FROM services WHERE id = ${service.id} FOR UPDATE
    `;
    if (!locked) throw new DeployError("SERVICE_NOT_FOUND", "Hizmet bulunamadı");
    await tx`
      DELETE FROM deployment_capacity_reservations
      WHERE service_id = ${service.id} AND expires_at <= NOW()
    `;
    const [{ deployments, reservations }] = await tx`
      SELECT
        (SELECT count(*)::int FROM deployments WHERE service_id = ${service.id} AND NOT adopted) AS deployments,
        (SELECT count(*)::int FROM deployment_capacity_reservations
         WHERE service_id = ${service.id} AND expires_at > NOW()) AS reservations
    `;
    if (deployments + reservations >= locked.app_quota) {
      throw new DeployError(
        "QUOTA_EXCEEDED",
        `Bu hizmette en fazla ${locked.app_quota} uygulama dağıtılabilir`,
      );
    }
    const [reservation] = await tx`
      INSERT INTO deployment_capacity_reservations (service_id, user_id)
      VALUES (${service.id}, ${userId})
      RETURNING id
    `;
    return {
      id: reservation.id,
      previousCount: deployments,
      effectiveCount: deployments + reservations + 1,
    };
  });
}

async function releaseCapacity(userId, reservationId) {
  if (!reservationId) return;
  await withUser(userId, (tx) => tx`
    DELETE FROM deployment_capacity_reservations WHERE id = ${reservationId}
  `).catch((error) => console.warn(`[deploy] kapasite rezervasyonu bırakılamadı: ${error.message}`));
}

async function consumeCapacity(tx, reservationId) {
  const rows = await tx`
    DELETE FROM deployment_capacity_reservations
    WHERE id = ${reservationId} AND expires_at > NOW()
    RETURNING id
  `;
  if (!rows.length) {
    throw new DeployError("CAPACITY_RESERVATION_EXPIRED", "Kaynak rezervasyonunun süresi doldu");
  }
}

async function applyServiceResourceShare(userId, service, deploymentCount) {
  const share = deploymentResourceShare(service, deploymentCount);
  const rows = await withUser(userId, (tx) => tx`
    SELECT id, coolify_app_uuid, runtime, engine_workload_id, COALESCE(coolify_resource_kind, 'APPLICATION') AS resource_kind
    FROM deployments WHERE service_id = ${service.id} AND NOT adopted ORDER BY created_at
  `);
  for (const row of rows) {
    if (row.resource_kind !== "APPLICATION") continue;
    await runtime.applyResourceLimits(row, share);
    await withUser(userId, (tx) => tx`
      UPDATE deployments
      SET assigned_cpu = ${share.cpus}, assigned_memory_mb = ${share.memoryMb},
          assigned_disk_gb = ${share.diskGb}, resource_limits_applied_at = NOW(),
          updated_at = NOW()
      WHERE id = ${row.id}
    `);
  }
  if (engineRuntimeEnabled()) {
    const databases = await withUser(userId, (tx) => tx`
      SELECT id, engine_workload_id FROM managed_databases WHERE service_id = ${service.id} AND runtime = 'ENGINE'
    `);
    for (const row of databases) {
      await syncEngineDatabasePool(row, share.cgroupParent)
        .catch((error) => console.warn(`[database] kaynak havuzu motora yazılamadı (${row.id}): ${error.message}`));
    }
  }
  return share;
}

function scheduleServiceResourceReconciliation(userId, serviceId) {
  const timer = setTimeout(async () => {
    let lock = null;
    for (let attempt = 0; attempt < 10 && !lock; attempt += 1) {
      lock = await acquireServiceMutationLocks([serviceId]).catch((error) => {
        if (error.code !== "SERVICE_BUSY") {
          console.warn(`[deploy] kaynak hizmet uzlaştırma kilidi alınamadı (${serviceId}): ${error.message}`);
        }
        return null;
      });
      if (!lock && attempt < 9) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!lock) return;
    try {
      await reconcileServiceResources(userId, serviceId);
    } catch (error) {
      console.warn(`[deploy] kaynak hizmet payı arka planda uzlaştırılamadı (${serviceId}): ${error.message}`);
    } finally {
      await releaseServiceMutationLocks(lock.serviceIds, lock.token);
    }
  }, 0);
  timer.unref?.();
}

export async function reconcileServiceResources(userId, serviceId) {
  const service = await findService(userId, serviceId);
  if (!service || service.plan_kind !== "CONTAINER") return 0;
  if (serviceResourcePoolMutationsBlocked(service)) return 0;
  const [{ count }] = await withUser(userId, (tx) => tx`
    SELECT count(*)::int AS count FROM deployments WHERE service_id = ${service.id} AND NOT adopted
  `);
  if (!count) return 0;
  await applyServiceResourceShare(userId, service, count);
  return count;
}

export async function reconcileAllDeploymentResources() {
  const owners = await sql`SELECT * FROM deployment_resource_reconcile_owners()`;
  for (const owner of owners) {
    const lock = await acquireServiceMutationLocks([owner.service_id]).catch((error) => {
      if (error.code !== "SERVICE_BUSY") {
        console.warn(`[deploy] kaynak uzlaştırma kilidi alınamadı (${owner.service_id}): ${error.message}`);
      }
      return null;
    });
    if (!lock) continue;
    try {
      await reconcileServiceResources(owner.user_id, owner.service_id);
    } catch (error) {
      console.warn(`[deploy] kaynak limitleri uzlaştırılamadı (${owner.service_id}): ${error.message}`);
    } finally {
      await releaseServiceMutationLocks(lock.serviceIds, lock.token);
    }
  }
  return owners.length;
}

/**
 * Hizmet için Coolify projesi yoksa açar; ilk açılışta sunucusunu da seçip kaydeder.
 * Hizmetin bütün kaynakları bu sunucuda kalır (özel ağ ve cgroup sunucuya özgü).
 */
async function ensureProject(userId, service) {
  if (service.coolify_project_uuid) {
    return { projectUuid: service.coolify_project_uuid, serverUuid: coolify.serviceServerUuid(service) };
  }

  const serverUuid = coolify.pickServer();
  const project = await coolify.createProject(
    `deployvera-${service.id.slice(0, 8)}`,
    `DeployVera hizmeti ${service.id}`,
  );
  const uuid = project?.uuid;
  if (!uuid) throw new DeployError("DEPLOY_ENGINE_ERROR", "VeraCore Engine proje kimliği döndürmedi");

  await withUser(userId, (tx) => tx`
    UPDATE services SET coolify_project_uuid = ${uuid}, coolify_server_uuid = ${serverUuid}, updated_at = NOW()
    WHERE id = ${service.id}
  `);

  return { projectUuid: uuid, serverUuid };
}

const installationId = (value) => {
  const normalized = String(value ?? "");
  return /^[1-9][0-9]*$/.test(normalized) ? normalized : null;
};

/**
 * Git kaynağını her derleme öncesi giriş yapan müşterinin güncel sağlayıcı
 * yetkisiyle doğrular. Coolify'daki başka bir müşteriye ait kaynak bu
 * kontrolde hiçbir zaman yetki kanıtı sayılmaz.
 */
/** Sahip adına çalışan collaborator isteğinde GERÇEK kullanıcının da depoya erişimini doğrular. */
async function assertActingUserRepositoryAccess(provider, ownerId, repoUrl) {
  try {
    await assertActorRepositoryAccess({
      provider, ownerId, actorId: authenticatedResourceActor(), repoUrl,
      providers: { github, gitlab, gitea: giteaOAuth },
    });
  } catch (error) {
    if (error instanceof DeployError) throw error;
    if (error instanceof github.GitHubError) throw new DeployError(error.code, error.message, rateLimitDetails(error));
    if (error instanceof gitlab.GitLabError || error instanceof giteaOAuth.GiteaOAuthError) throw new DeployError(error.code, error.message);
    throw error;
  }
}

async function assertDeploymentSourceAccess(userId, deployment, { repairLegacy: requestedRepair = false, application = null } = {}) {
  // Motor satırında Coolify kaynak bağı/onarımı yoktur: yalnız sağlayıcı yetkisi denetlenir.
  const engineRow = isEngine(deployment);
  const repairLegacy = requestedRepair && !engineRow;
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  try {
    if (provider !== "GITEA" && internalGiteaCloneUrl(deployment.repo_url)) {
      if (!(await internalGiteaAllowed(userId))) {
        throw new DeployError("INTERNAL_GIT_ACCESS_FORBIDDEN", "Bu kurum içi depoyu kullanma yetkiniz yok");
      }
      if (repairLegacy && (await giteaOAuth.status(userId)).connected) {
        const repository = await giteaOAuth.assertRepositoryAccess(userId, deployment.repo_url);
        await coolify.setApplicationSource(deployment.coolify_app_uuid, {
          repoUrl: await giteaOAuth.repositoryCloneUrl(userId, repository.id), branch: deployment.branch,
        });
        await coolify.setApplicationAutoDeploy(deployment.coolify_app_uuid, false);
        // Otomatik dağıtım açıkken geçiş yapılıyorsa imzalı push webhook'u kurulur;
        // kurulamazsa sessizce kapanır ve kullanıcı ayarı yeniden açabilir.
        const webhookId = deployment.auto_deploy === true
          ? await createGiteaPushWebhook(userId, repository.id, `DeployVera ${deployment.name}`).catch((error) => {
            console.warn(`[gitea] legacy otomatik dağıtım webhook'u kurulamadı: ${error.message}`);
            return null;
          })
          : null;
        await withUser(userId, tx => tx`
          UPDATE deployments SET source_provider = 'GITEA', source_project_id = ${repository.id},
            source_webhook_id = ${webhookId}, auto_deploy = ${webhookId !== null}, updated_at = NOW()
          WHERE id = ${deployment.id}
        `);
        deployment.source_provider = "GITEA";
        deployment.source_project_id = repository.id;
        deployment.source_webhook_id = webhookId;
        deployment.auto_deploy = webhookId !== null;
        return repository;
      }
      return null;
    }
    if (provider === "GITHUB") {
      const repository = await github.assertRepositoryAccess(userId, deployment.repo_url);
      const authorizedInstallationId = installationId(repository.installationId);
      const boundInstallationId = installationId(deployment.source_installation_id);
      if (!authorizedInstallationId || (boundInstallationId && boundInstallationId !== authorizedInstallationId)) {
        throw new DeployError(
          "GITHUB_REPO_FORBIDDEN",
          "Dağıtım başka bir GitHub kurulumuna bağlı; bu hesapla kullanılamaz",
        );
      }
      let coolifyInstallationId = engineRow ? authorizedInstallationId : await coolify.applicationGitHubInstallationId(
        deployment.coolify_app_uuid,
        { application },
      );
      if (!coolifyInstallationId) {
        if (!repairLegacy) {
          throw new DeployError(
            "GITHUB_REAUTH_REQUIRED",
            "Dağıtımın Coolify GitHub kaynağını yeniden doğrulayın",
          );
        }
        // Eski kaydın Coolify'da da kaynak bağı yoksa ileri sürümlerde
        // desteklenen API yoluyla bağlamayı deneriz. Mevcut Coolify bunu
        // reddederse kayıt fail-closed kapalı kalır.
        const githubAppUuid = await coolify.githubAppForInstallation(authorizedInstallationId);
        const repositoryPath = new URL(deployment.repo_url).pathname
          .replace(/^\/+|\/+$/g, "")
          .replace(/\.git$/i, "");
        await coolify.setApplicationSource(deployment.coolify_app_uuid, {
          repoUrl: repositoryPath,
          branch: deployment.branch,
          githubAppUuid,
        });
        coolifyInstallationId = authorizedInstallationId;
      }
      if (coolifyInstallationId !== authorizedInstallationId) {
        throw new DeployError(
          "GITHUB_REPO_FORBIDDEN",
          "Coolify kaynağı başka bir GitHub kurulumuna bağlı",
        );
      }
      if (!boundInstallationId) {
        await withUser(userId, (tx) => tx`
          UPDATE deployments
          SET source_installation_id = ${authorizedInstallationId}, updated_at = NOW()
          WHERE id = ${deployment.id}
        `);
      }
      return repository;
    }

    if (provider === "GITLAB") {
      const repository = await gitlab.assertRepositoryAccess(userId, deployment.repo_url);
      if (Number(repository.id) !== Number(deployment.source_project_id)) {
        throw new DeployError(
          "GITLAB_REPO_FORBIDDEN",
          "Dağıtım başka bir GitLab projesine bağlı; bu hesapla kullanılamaz",
        );
      }
      return repository;
    }
    if (provider === "GITEA") {
      if (!(await internalGiteaConnectorAllowed(userId))) throw new DeployError("INTERNAL_GITEA_CONNECTOR_FORBIDDEN");
      const repository = await giteaOAuth.assertRepositoryAccess(userId, deployment.repo_url);
      if (Number(repository.id) !== Number(deployment.source_project_id)) {
        throw new DeployError("GITEA_REPO_FORBIDDEN", "Dağıtım bu Gitea hesabının bağlı olduğu depoya ait değil");
      }
      if (repairLegacy) {
        const cloneUrl = await giteaOAuth.repositoryCloneUrl(userId, repository.id);
        const application = await coolify.getApplication(deployment.coolify_app_uuid);
        if (application.git_repository !== cloneUrl) await coolify.setApplicationSource(deployment.coolify_app_uuid, { repoUrl: cloneUrl, branch: deployment.branch });
      }
      return repository;
    }
  } catch (error) {
    if (error instanceof DeployError) throw error;
    if (error instanceof github.GitHubError || error instanceof gitlab.GitLabError || error instanceof giteaOAuth.GiteaOAuthError) {
      throw new DeployError(error.code, error.message, rateLimitDetails(error));
    }
    throw error;
  }
  return null;
}


/**
 * Compose oluşturma ön koşulları: yalnız herkese açık (PUBLIC exposure), tek
 * depo-kök dosyası, statik/Dockerfile ayarı yok. Dosya Coolify'a gitmeden önce
 * sağlayıcıdan okunup doğrulanır; ilk deploy'da kapı bunu yeniden yapar.
 */
async function planComposeCreation({ userId, input, sourceLocation, branch, repoUrl, sourceProvider }) {
  const invalid = (code, extra = {}) => new DeployError("COMPOSE_INVALID", "Compose yapılandırması reddedildi", { issues: [{ severity: "blocker", code, ...extra }] });
  if (input.isStatic === true) throw invalid("compose_option_unsupported", { params: { option: "isStatic" } });
  if ((input.exposure ?? "PUBLIC") !== "PUBLIC") throw invalid("compose_option_unsupported", { params: { option: "exposure" } });
  if (sourceLocation.baseDirectory !== undefined && sourceLocation.baseDirectory !== DEFAULT_BASE_DIRECTORY) throw invalid("compose_location");
  const file = composeFileFromLocation(input.composeFile);
  if (!file) throw invalid("compose_location");
  let checked;
  try { checked = await validateComposeSource({ userId, sourceProvider, repoUrl, branch }, { composeFile: file }); }
  catch (error) {
    if (error instanceof ComposeRejectedError) throw new DeployError("COMPOSE_INVALID", "Compose yapılandırması reddedildi", { issues: error.issues });
    throw error;
  }
  const exposed = checked.validation.summary.publicPorts;
  const candidates = [...new Set(exposed.map((entry) => entry.service))];
  const wanted = typeof input.composeService === "string" && input.composeService ? input.composeService : null;
  if (wanted && !candidates.includes(wanted)) throw invalid("compose_service_unknown", { service: wanted });
  if (!wanted && candidates.length > 1) throw invalid("compose_service_required", { params: { services: candidates.join(", ") } });
  const service = wanted ?? candidates[0] ?? null;
  const ports = service ? exposed.filter((entry) => entry.service === service).map((entry) => entry.port) : [];
  if (ports.length > 1 && !(Number(input.port) && ports.includes(Number(input.port)))) throw invalid("multiple_ports", { service, params: { ports: ports.join(", ") } });
  return { location: composeLocationFor(file), service, port: service ? (ports.length === 1 ? ports[0] : Number(input.port)) : null, sha: checked.sha };
}

/**
 * Internal kipinde (INTERNAL_APP_BASE_DOMAIN tanımlıysa) uygulamanın varsayılan adresi: proje (hizmet) adı
 * ve uygulama adından kısa, okunur bir host. Tanımsızsa null döner ve eski davranış korunur.
 * Çakışma denetimi Coolify'daki tüm adresleri ve bu hizmetin kayıtlı adreslerini kapsar.
 */
async function internalShortDomain(userId, service, appName) {
  if (!internalShortUrlsEnabled()) return null;
  const [own, applications] = await Promise.all([
    withUser(userId, (tx) => tx`SELECT domain, custom_domain FROM deployments WHERE service_id = ${service.id}`),
    coolify.listApplications().catch(() => []),
  ]);
  const existingHosts = [
    ...own.flatMap((row) => [row.domain, row.custom_domain]),
    ...applications.map((application) => application?.fqdn),
  ];
  return internalDefaultAppDomain({ projectName: service.label, appName, firstApp: own.length === 0, existingHosts });
}

/** ZipError -> DeployError (kodlar panelde 5 dilli metne eşlenir; ileti sabittir, iç bilgi taşımaz). */
function zipDeployError(error) {
  if (!(error instanceof ZipError)) return error;
  return new DeployError(error.code, zipUploads.zipMessage(error.code));
}

export async function createDeployment(userId, serviceId, input, { publicOnly = false } = {}) {
  const buildPack = normalizeCreationBuildPack(input.buildPack, { php: Boolean(input.phpVersion && input.phpVersion !== "auto" && normalizePhpVersion(input.phpVersion)) });
  const sourceLocation = sourceLocationFor(input, buildPack);
  let initialEnv;
  try { initialEnv = validateInitialEnv(input.envVars); }
  catch (error) { throw new DeployError(error.message, "Geçersiz başlangıç ortam değişkenleri"); }
  let initialPreviewAuth = null;
  if (input.previewAuth !== undefined) {
    try { initialPreviewAuth = previewCredentials(input.previewAuth); }
    catch(error) { if (error instanceof PreviewAuthError) throw new DeployError(error.code, "Proje şifresi koşulları karşılanmıyor"); throw error; }
    if (input.previewAuth.enabled && ((input.exposure ?? "PUBLIC") !== "PUBLIC" || buildPack === "dockercompose")) throw new DeployError("PREVIEW_AUTH_UNAVAILABLE", "Şifre koruması internete açık tek uygulamalarda kullanılabilir");
  }
  const service = await findService(userId, serviceId);
  if (!service) throw new DeployError("SERVICE_NOT_FOUND", "Hizmet bulunamadı");
  if (service.plan_kind !== "CONTAINER") {
    throw new DeployError("PLAN_NOT_DEPLOYABLE", "Bu paket konteyner dağıtımını desteklemiyor");
  }
  if (service.status !== "ACTIVE" || service.payment_overdue) {
    throw new DeployError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
  if (serviceResourcePoolMutationsBlocked(service)) {
    throw new DeployError(
      "RESOURCE_POOL_MAINTENANCE",
      "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
    );
  }

  const exposure = input.exposure ?? "PUBLIC";
  if (!["PUBLIC", "PRIVATE"].includes(exposure)) {
    throw new DeployError("EXPOSURE_INVALID", "Erişim modu geçersiz");
  }
  let source = String(input.source || "public").toLowerCase();
  if (!["public", "github", "gitlab", "gitea", "zip"].includes(source)) {
    throw new DeployError("SOURCE_PROVIDER_INVALID", "Geçersiz Git sağlayıcısı");
  }
  // ZIP: yüklemenin kullanıcıya ait, bağlanmamış ve diskte olduğu ŞİMDİ doğrulanır; bağlama atomik olarak aşağıda yapılır.
  const zipSource = source === "zip";
  if (zipSource && (publicOnly || buildPack === "dockercompose")) {
    throw new DeployError("SOURCE_PROVIDER_INVALID", "ZIP kaynağı bu işlemde kullanılamaz");
  }
  let zipUpload = null;
  if (zipSource) {
    try { zipUpload = await zipUploads.requireUsableUpload(userId, input.repoUrl); }
    catch (error) { throw zipDeployError(error); }
  }
  const repoUrl = zipSource ? zipUploads.repoUrlFor(zipUpload.id) : normalizeRepoUrl(input.repoUrl);
  // `publicOnly` (yönetici müşteri adına oluşturma): müşterinin bağlı Gitea jetonu asla kullanılmaz.
  if (!publicOnly && source === "public" && internalGiteaCloneUrl(repoUrl) && (await giteaOAuth.status(userId)).connected) source = "gitea";
  const githubSource = source === "github";
  const gitlabSource = source === "gitlab";
  const giteaSource = source === "gitea";
  // Panel-API eşdeğerliği: PATCH uçlarındaki Studio+ kuralları oluşturma ucunda da geçerli.
  let planFeatures;
  try {
    planFeatures = creationPlanFeatures({
      planId: service.plan_id, giteaSource,
      requestedAutoDeploy: zipSource ? false : input.autoDeploy, previewAuthEnabled: initialPreviewAuth?.is_http_basic_auth_enabled === true,
    });
  } catch (error) {
    if (error instanceof ParityError) throw new DeployError(error.code, error.message);
    throw error;
  }
  // ZIP projesinde push tetikleyicisi yoktur: kaynak değişmez, otomatik dağıtım her zaman kapalı.
  if (zipSource) planFeatures = { ...planFeatures, autoDeploy: false };
  if (giteaSource && !giteaOAuth.isConfigured()) {
    throw new DeployError("GITEA_NOT_CONFIGURED", "Gitea bağlantısı sunucuda yapılandırılmamış");
  }
  const internalGiteaSource = Boolean(internalGiteaCloneUrl(repoUrl));
  if (internalGiteaSource && !giteaSource && source !== "public") {
    throw new DeployError("SOURCE_PROVIDER_INVALID", "Kurum içi depo normal depo alanından eklenmeli");
  }
  if (internalGiteaSource && !giteaSource && !(await internalGiteaAllowed(userId))) {
    throw new DeployError("INTERNAL_GIT_ACCESS_FORBIDDEN", "Bu kurum içi depoyu kullanma yetkiniz yok");
  }
  let githubInstallationId = null;
  let gitlabRepository = null;
  let giteaRepository = null;
  if (githubSource) {
    if (!coolify.isGitHubConfigured()) {
      throw new DeployError("GITHUB_NOT_CONFIGURED", "Coolify GitHub App kaynağı yapılandırılmamış");
    }
    try {
      const repository = await github.assertRepositoryAccess(userId, repoUrl);
      githubInstallationId = repository.installationId;
      await assertActingUserRepositoryAccess("GITHUB", userId, repoUrl);
    } catch (error) {
      if (error instanceof DeployError) throw error;
      if (error instanceof github.GitHubError) throw new DeployError(error.code, error.message, rateLimitDetails(error));
      throw error;
    }
  }
  if (gitlabSource) {
    if (!gitlab.isConfigured()) throw new DeployError("GITLAB_NOT_CONFIGURED", "GitLab bağlantısı yapılandırılmamış");
    if (new URL(repoUrl).hostname !== gitlab.host()) {
      throw new DeployError("GITLAB_REPO_FORBIDDEN", "Depo bağlı GitLab sunucusuna ait değil");
    }
    try {
      gitlabRepository = await gitlab.assertRepositoryAccess(userId, repoUrl);
      await assertActingUserRepositoryAccess("GITLAB", userId, repoUrl);
    } catch (error) {
      if (error instanceof gitlab.GitLabError) throw new DeployError(error.code, error.message);
      throw error;
    }
  }
  if (giteaSource) {
    // PAT connections on older Gitea versions need only the instance origin;
    // OAuth client credentials are required only for the OAuth flow itself.
    if (!giteaOAuth.origin()) throw new DeployError("GITEA_NOT_CONFIGURED", "Gitea sunucu adresi yapılandırılmamış");
    if (new URL(repoUrl).origin !== giteaOAuth.origin()) {
      throw new DeployError("GITEA_REPO_FORBIDDEN", "Depo bağlı Gitea sunucusuna ait değil");
    }
    try {
      giteaRepository = await giteaOAuth.assertRepositoryAccess(userId, repoUrl);
      await assertActingUserRepositoryAccess("GITEA", userId, repoUrl);
    } catch (error) {
      if (error instanceof giteaOAuth.GiteaOAuthError) throw new DeployError(error.code, error.message);
      throw error;
    }
  }
  // Internal: GitHub/GitLab dışındaki herkese açık depolar (iç Gitea dahil) `git ls-remote` ile doğrulanır; dal belirtilmediyse
  // varsayılan dal kullanılır. Üretimde bu dal çalışmaz (normalizeRepoUrl başka sunucuyu zaten reddeder).
  let publicGitDefaultBranch = null;
  const publicHost = new URL(repoUrl).hostname.toLowerCase();
  const customPublicGit = source === "public" && internalMode() && (internalGiteaSource || !["github.com", "gitlab.com", gitlab.host()].includes(publicHost));
  if (customPublicGit) {
    try {
      const checked = await lsRemotePublic(repositoryCloneUrl(repoUrl), { branch: input.branch ? normalizeBranch(input.branch) : undefined });
      publicGitDefaultBranch = checked.defaultBranch ?? (checked.branches.includes("main") ? "main" : checked.branches[0]);
    } catch (error) {
      if (error instanceof PublicGitError) throw new DeployError(error.code, error.message);
      throw error;
    }
  }
  if (source === "public" && !internalGiteaSource && !customPublicGit) {
    try {
      const host = new URL(repoUrl).hostname.toLowerCase();
      if (host === "github.com") await github.assertPublicRepository(repoUrl);
      else if (host === "codeberg.org") publicGitDefaultBranch = (await codeberg.assertPublicRepository(repoUrl)).defaultBranch;
      else await gitlab.assertPublicRepository(repoUrl);
    } catch (error) {
      if (error instanceof github.GitHubError || error instanceof gitlab.GitLabError) {
        throw new DeployError(error.code, error.message, rateLimitDetails(error));
      }
      if (error instanceof codeberg.CodebergError) throw new DeployError(error.code, error.message);
      throw error;
    }
  }
  const branch = zipSource ? zipUploads.ZIP_BRANCH : normalizeBranch(input.branch || publicGitDefaultBranch || undefined);
  const composePlan = buildPack === "dockercompose"
    ? await planComposeCreation({
      userId, input, sourceLocation, branch, repoUrl,
      sourceProvider: gitlabSource ? "GITLAB" : giteaSource ? "GITEA" : githubSource ? "GITHUB" : "PUBLIC",
    })
    : null;
  const auto = AUTO_BUILD_PACKS.has(buildPack);
  const nodeVersion = auto ? normalizeNodeVersion(input.nodeVersion) : null;
  const phpVersion = buildPack === "nixpacks" ? normalizePhpVersion(input.phpVersion) : null;
  if (buildPack === "railpack" && normalizePhpVersion(input.phpVersion)) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "PHP sürüm seçimi Nixpacks ile kullanılabilir");
  const pythonVersion = auto ? normalizePythonVersion(input.pythonVersion) : null;
  const installCommand = auto ? normalizeBuildCommand(input.installCommand, "installCommand") : null;
  const buildCommand = auto ? normalizeBuildCommand(input.buildCommand, "buildCommand") : null;
  const startCommand = auto ? normalizeBuildCommand(input.startCommand, "startCommand") : null;
  const isStatic = input.isStatic === true;
  if (phpVersion && isStatic) throw new DeployError("PHP_STATIC_INVALID", "PHP için statik site modunu kapatın");
  if (isStatic && !STATIC_BUILD_PACKS.has(buildPack)) {
    throw new DeployError(
      "STATIC_BUILD_PACK_INVALID",
      "Statik frontend modu yalnız Nixpacks veya Railpack ile kullanılabilir",
    );
  }
  const publishDirectory = isStatic ? normalizePublishDirectory(input.publishDirectory, { allowRoot: source === "public" || zipSource }) : undefined;
  // Coolify statik Nixpacks imajını Nginx ile ve iç port 80'de çalıştırır.
  const port = isStatic ? 80 : Number(input.port) || 3000;
  if (!isValidPort(port)) throw new DeployError("PORT_INVALID", "Port 1-65535 aralığında bir tam sayı olmalı");

  const serviceLock = await acquireServiceMutationLocks([service.id]);
  let reservation = null;
  let appUuid = null;
  let privateKeyUuid = null;
  let deployKeyId = null;
  let webhookId = null;
  let webhookSecret = null;
  let giteaWebhookId = null;
  try {
    reservation = await reserveCapacity(userId, service);
    const resourceShare = await applyServiceResourceShare(
      userId,
      service,
      reservation.effectiveCount,
    );

    // OAuth kullanıcı jetonu repo seçimini kullanıcı yetkileriyle sınırlar;
    // Coolify ise klonlamak için aynı installation'a bağlı kendi kaynağını kullanır.
    const githubAppUuid = githubSource
      ? await coolify.githubAppForInstallation(githubInstallationId)
      : null;

    const slug = buildSlug(input.name || repoUrl.split("/").pop());
    const domain = (await internalShortDomain(userId, service, input.name || repoUrl.split("/").pop())) ?? coolify.managedDomainFor(slug);
    const { projectUuid, serverUuid } = await ensureProject(userId, service);
    const composeFields = composePlan
      ? { composeLocation: composePlan.location, composeDomains: composePlan.service ? [{ name: composePlan.service, domain: `https://${domain}:${composePlan.port}` }] : [] }
      : {};

    let created;
    if (gitlabSource) {
      const key = gitlab.generateDeployKey();
      const privateKey = await coolify.createPrivateKey(`DeployVera ${slug}`, key.privateKey);
      privateKeyUuid = privateKey?.uuid;
      if (!privateKeyUuid) throw new DeployError("DEPLOY_ENGINE_ERROR", "Deploy key saklanamadı");

      const deployKey = await gitlab.addDeployKey(userId, gitlabRepository.id, key.publicKey, `DeployVera ${slug}`);
      deployKeyId = deployKey?.id;
      webhookSecret = crypto.randomBytes(32).toString("base64url");
      const webhook = await gitlab.addWebhook(userId, gitlabRepository.id, webhookSecret);
      webhookId = webhook?.id;
      if (!deployKeyId || !webhookId) throw new DeployError("GITLAB_SETUP_FAILED", "GitLab erişimi kurulamadı");

      created = await coolify.createPrivateDeployKeyApplication({
        projectUuid, serverUuid, privateKeyUuid, name: slug, repoUrl: gitlabRepository.sshUrl,
        branch, buildPack, port, isStatic, isSpa: isStatic, publishDirectory, domain, exposure,
        ...sourceLocation, ...composeFields, ...resourceShare,
      });
    } else if (zipSource) {
      created = await coolify.createPublicApplication({
        projectUuid, serverUuid, name: slug, repoUrl: zipUploads.cloneUrl(zipUpload.id), autoDeploy: false,
        branch, buildPack, port, isStatic, isSpa: isStatic, publishDirectory, domain, exposure,
        ...sourceLocation, ...composeFields, ...resourceShare,
      });
    } else if (giteaSource) {
      if (planFeatures.autoDeploy) {
        if (!giteaOAuth.autoDeployConfigured()) {
          throw new DeployError("GITEA_AUTODEPLOY_UNAVAILABLE", "Gitea push webhook sunucu tarafında yapılandırılmamış");
        }
        const hook = await giteaOAuth.addPushWebhook(userId, giteaRepository.id, `DeployVera ${slug}`);
        giteaWebhookId = hook?.id ?? null;
        if (!giteaWebhookId) throw new DeployError("GITEA_SETUP_FAILED", "Gitea push webhook oluşturulamadı");
      }
      created = await coolify.createPublicApplication({
        projectUuid, serverUuid, name: slug, repoUrl: await giteaOAuth.repositoryCloneUrl(userId, giteaRepository.id), autoDeploy: false,
        branch, buildPack, port, isStatic, isSpa: isStatic, publishDirectory, domain, exposure,
        ...sourceLocation, ...composeFields, ...resourceShare,
      });
    } else {
      const createApplication = githubSource
        ? coolify.createPrivateGitHubApplication
        : coolify.createPublicApplication;
      created = await createApplication({
        projectUuid,
        serverUuid,
        ...(githubAppUuid ? { githubAppUuid } : {}),
        name: slug, repoUrl: repositoryCloneUrl(repoUrl), branch, buildPack, port, isStatic, isSpa: isStatic,
        publishDirectory, domain, exposure,
        ...sourceLocation, ...composeFields, ...resourceShare,
      });
    }

    appUuid = created?.uuid;
    if (!appUuid) throw new DeployError("DEPLOY_ENGINE_ERROR", "VeraCore Engine uygulama kimliği döndürmedi");
    // Fail closed: never publish/create a first build if initial protection fails.
    if (initialPreviewAuth) {
      try { await coolify.setApplicationPreviewAuth(appUuid, initialPreviewAuth); }
      catch { throw new DeployError("PREVIEW_AUTH_UNAVAILABLE", "Proje şifre koruması kurulamadı; dağıtım başlatılmadı"); }
    }
    // Ücretsiz pakette derleme sınırı ilk build'den önce yazılır (ücretlide değişken hiç yok, silinecek bir şey yok).
    if (resourceShare.buildLimits) {
      try { await coolify.syncBuildLimitEnvs(appUuid, resourceShare.buildLimits); }
      catch { throw new DeployError("BUILD_LIMITS_UNAVAILABLE", "Derleme sınırları kurulamadı; dağıtım başlatılmadı"); }
    }
    // Gitea push'ları yalnız imzalı, allowlist denetimli kendi webhook
    // yolumuzdan geçer. Coolify'ın public-repo native tetikleyicisi bu
    // denetimleri atlayabileceği için ilk build'den önce kapatılır.
    if (internalGiteaSource || giteaSource || zipSource) await coolify.setApplicationAutoDeploy(appUuid, false);
    // İlk build tetiklenmeden önce yazılır ve Coolify uygulamasında kaldığı
    // için sonraki manuel/otomatik deploy'larda da aynı sürüm kullanılır.
    if (nodeVersion) await coolify.setEnv(appUuid, versionEnvKey(buildPack, "node"), nodeVersion);
    if (phpVersion) await coolify.setEnv(appUuid, "DEPLOYVERA_PHP_VERSION", phpVersion);
    if (pythonVersion) await coolify.setEnv(appUuid, versionEnvKey(buildPack, "python"), pythonVersion);
    for (const entry of initialEnv) {
      try { await coolify.setEnv(appUuid, entry.key, entry.value, { ...environmentScope(entry.key, entry.buildTime).options, is_multiline: entry.value.includes("\n") }); }
      catch { throw new DeployError("ENV_WRITE_FAILED", "Başlangıç ortam değişkenleri kaydedilemedi"); }
    }
    if (installCommand || buildCommand || startCommand) {
      await coolify.setApplicationBuildSettings(appUuid, {
        buildPack, port, isStatic, isSpa: isStatic, publishDirectory: publishDirectory || "/dist", ...sourceLocation,
        installCommand: installCommand || "", buildCommand: buildCommand || "", startCommand: startCommand || "",
      }, exposure === "PRIVATE" ? "" : domain || "");
    }

    const rows = await withUser(userId, async (tx) => {
      await consumeCapacity(tx, reservation.id);
      const inserted = await tx`
        INSERT INTO deployments (
          service_id, user_id, name, repo_url, branch, build_pack, port,
          domain, exposure, status, coolify_app_uuid, source_provider, source_project_id,
          source_installation_id,
          source_deploy_key_id, source_webhook_id, source_webhook_secret_hash,
          coolify_private_key_uuid, assigned_cpu, assigned_memory_mb, assigned_disk_gb,
          resource_limits_applied_at, auto_deploy
        )
        VALUES (
          ${service.id}, ${userId}, ${slug}, ${repoUrl}, ${branch}, ${buildPack}, ${composePlan?.port ?? port},
          ${domain}, ${exposure}, ${"QUEUED"}, ${appUuid},
          ${zipSource ? "ZIP" : gitlabSource ? "GITLAB" : giteaSource ? "GITEA" : githubSource ? "GITHUB" : "PUBLIC"},
          ${gitlabRepository?.id ?? giteaRepository?.id ?? null}, ${githubInstallationId}, ${gitlabSource ? deployKeyId : null}, ${gitlabSource ? webhookId : giteaWebhookId},
          ${gitlabSource && webhookSecret ? gitlab.webhookSecretHash(webhookSecret) : null}, ${privateKeyUuid},
          ${resourceShare.cpus}, ${resourceShare.memoryMb}, ${resourceShare.diskGb}, NOW(), ${planFeatures.autoDeploy}
        )
        RETURNING *
      `;
      if (zipSource) await zipUploads.claimUpload(tx, userId, zipUpload.id, inserted[0].id);
      return inserted;
    });
    reservation = null;
    return deploymentNetworkMetadata(rows[0]);
  } catch (error) {
    if (appUuid) await coolify.deleteApplication(appUuid).catch(() => {});
    if (gitlabSource && (deployKeyId || webhookId)) {
      await gitlab.cleanupRepositoryAccess(userId, {
        projectId: gitlabRepository.id, deployKeyId, webhookId,
      }).catch(() => {});
    }
    if (giteaSource && giteaWebhookId) {
      await giteaOAuth.cleanupRepositoryAccess(userId, {
        repositoryId: giteaRepository.id, webhookId: giteaWebhookId,
      }).catch((cleanupError) => console.warn(`[gitea] webhook temizlenemedi: ${cleanupError.message}`));
    }
    if (privateKeyUuid) await coolify.deletePrivateKey(privateKeyUuid).catch(() => {});
    await releaseCapacity(userId, reservation?.id);
    reservation = null;
    await reconcileServiceResources(userId, service.id).catch((rollbackError) => {
      console.error(`[deploy] kaynak payı geri alınamadı: ${rollbackError.message}`);
    });
    if (error instanceof gitlab.GitLabError || error instanceof giteaOAuth.GiteaOAuthError) throw new DeployError(error.code, error.message);
    if (error instanceof ZipError) throw zipDeployError(error);
    throw error;
  } finally {
    await releaseCapacity(userId, reservation?.id);
    await releaseServiceMutationLocks(serviceLock.serviceIds, serviceLock.token);
  }
}

/**
 * `service_status`/`service_is_trial` bilerek ekleniyor: panel, hizmet
 * askıya alınmışken (ödeme gecikmesi ya da deneme süresi bitimi) başlat/
 * yeniden dağıt düğmelerini isteği hiç göndermeden kapatabilsin diye
 * (bkz. user-panel deployment-detail.tsx).
 */
export async function findDeployment(userId, deploymentId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT d.*, s.plan_id AS plan_id, s.status AS service_status, s.is_trial AS service_is_trial, EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS service_payment_overdue,
           s.resource_pool_state AS service_resource_pool_state,
           s.disk_pool_state AS service_disk_pool_state,
           (auth_user_role(${userId}) = 'admin') AS user_is_admin
    FROM deployments d JOIN services s ON s.id = d.service_id
    WHERE d.id = ${deploymentId}
  `);
  const deployment = rows[0];
  return deployment && {
    ...deploymentNetworkMetadata(deployment),
    commit_deploy_supported:
      ["GITHUB", "GITLAB", "GITEA"].includes(String(deployment.source_provider || "").toUpperCase()) ||
      Boolean(internalGiteaCloneUrl(deployment.repo_url)),
  };
}

/**
 * Görünen proje adını ve sonraki derlemenin git kaynağını günceller.
 * Görünen ad Coolify'ın iç slug'ından ayrı tutulur; böylece yeniden adlandırma
 * çalışan konteynerin alan adını veya ağ kimliğini değiştirmez.
 */
export async function updateDeployment(userId, deploymentId, input) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  if (String(deployment.source_provider || "").toUpperCase() === "ZIP") {
    // ZIP projesinin kaynağı değişmez (yeni sürüm = yeni yükleme); yalnız görünen ad güncellenir.
    if ((input.repoUrl !== undefined && input.repoUrl !== deployment.repo_url) || (input.branch !== undefined && input.branch !== deployment.branch)) {
      throw new DeployError("REPOSITORY_CHANGE_UNSUPPORTED", "ZIP projesinde kaynak değiştirilemez; yeni bir ZIP ile yeni proje oluşturun");
    }
    const zipName = normalizeDeploymentName(input.name);
    await withUser(userId, (tx) => tx`UPDATE deployments SET name = ${zipName}, updated_at = NOW() WHERE id = ${deploymentId}`);
    return findDeployment(userId, deploymentId);
  }
  const name = normalizeDeploymentName(input.name);
  const repoUrl = normalizeRepoUrl(input.repoUrl);
  const branch = normalizeBranch(input.branch);
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  const repoChanged = repoUrl !== deployment.repo_url;
  const branchChanged = branch !== deployment.branch;
  if ((repoChanged || branchChanged) && deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");

  if ((repoChanged || branchChanged) && ["QUEUED", "BUILDING", "STARTING"].includes(deployment.status)) {
    throw new DeployError("SOURCE_MUTATION_BLOCKED", "Derleme sürerken depo veya dal değiştirilemez");
  }

  const internalGiteaSource = Boolean(internalGiteaCloneUrl(repoUrl));
  if (internalGiteaSource && provider !== "PUBLIC" && provider !== "GITEA") {
    throw new DeployError("SOURCE_PROVIDER_INVALID", "Kurum içi depo normal depo alanından eklenmeli");
  }
  if (internalGiteaSource && provider !== "GITEA" && !(await internalGiteaAllowed(userId))) {
    throw new DeployError("INTERNAL_GIT_ACCESS_FORBIDDEN", "Bu kurum içi depoyu kullanma yetkiniz yok");
  }
  let coolifyRepo = repositoryCloneUrl(repoUrl);
  let githubInstallationId = deployment.source_installation_id;
  if (provider === "GITHUB") {
    if (repoChanged || branchChanged) {
      if (new URL(repoUrl).hostname !== "github.com") {
        throw new DeployError("GITHUB_REPO_FORBIDDEN", "GitHub projesi yalnız GitHub deposu kullanabilir");
      }
      try {
        // Hem sahip (Coolify GitHub bağlaması için kurulum kimliği) hem gerçek işlemi yapan kullanıcı doğrulanır.
        const repository = await github.assertRepositoryAccess(userId, repoUrl);
        await assertActingUserRepositoryAccess("GITHUB", userId, repoUrl);
        githubInstallationId = repository.installationId;
        // Coolify's application PATCH cannot change its GitHub App binding.
        // Keep the existing installation and reject a switch before any write.
        // Motor depoyu kullanıcının kendi yetkisiyle okur; kurulum bağı yalnız satırda durur ve aşağıda güncellenir.
        const currentInstallationId = isEngine(deployment) ? installationId(repository.installationId) : await coolify.applicationGitHubInstallationId(
          deployment.coolify_app_uuid,
        );
        if (currentInstallationId !== installationId(repository.installationId)) {
          throw new DeployError(
            "REPOSITORY_CHANGE_UNSUPPORTED",
            "Farklı GitHub bağlantısı için yeni dağıtım oluşturun",
          );
        }
        coolifyRepo = new URL(repoUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
      } catch (error) {
        if (error instanceof DeployError) throw error;
        if (error instanceof github.GitHubError) throw new DeployError(error.code, error.message, rateLimitDetails(error));
        throw error;
      }
    }
  } else if (provider === "GITLAB") {
    if (repoChanged) {
      // Coolify'ın application PATCH şeması private_key_uuid kabul etmiyor.
      // Eski repoya özel anahtarı yeni repoya bağlamak çalışmayan kayıt üretir.
      throw new DeployError(
        "REPOSITORY_CHANGE_UNSUPPORTED",
        "Özel GitLab projesinde farklı repo için yeni dağıtım oluşturun",
      );
    }
    if (branchChanged) {
      await assertDeploymentSourceAccess(userId, deployment);
      await assertActingUserRepositoryAccess("GITLAB", userId, deployment.repo_url);
    }
  } else if (provider === "GITEA") {
    if (repoChanged) {
      throw new DeployError("REPOSITORY_CHANGE_UNSUPPORTED", "Özel Gitea deposunda farklı repo için yeni dağıtım oluşturun");
    }
    if (branchChanged) {
      await assertDeploymentSourceAccess(userId, deployment);
      await assertActingUserRepositoryAccess("GITEA", userId, deployment.repo_url);
    }
  } else if (provider !== "PUBLIC") {
    throw new DeployError("REPOSITORY_CHANGE_UNSUPPORTED", "Bu kaynak türünde depo değiştirilemiyor");
  }

  if ((repoChanged || branchChanged) && isEngine(deployment)) {
    await runtime.applySource(deployment, { repoUrl: repoChanged ? repoUrl : undefined, branch });
  } else if (repoChanged || branchChanged) {
    await coolify.setApplicationSource(deployment.coolify_app_uuid, {
      repoUrl: repoChanged ? coolifyRepo : undefined,
      branch,
    });
  }

  await withUser(userId, (tx) => tx`
    UPDATE deployments
    SET name = ${name}, repo_url = ${repoUrl}, branch = ${branch},
        source_installation_id = ${provider === "GITHUB" ? githubInstallationId : null},
        updated_at = NOW()
    WHERE id = ${deploymentId}
  `);
  return findDeployment(userId, deploymentId);
}

/**
 * Destek ekibinin müşterinin yerine değiştirebileceği kaynaklar bilinçli
 * olarak public veya kurum içi Gitea ile sınırlıdır. Özel GitHub/GitLab
 * bağlantıları müşterinin OAuth yetkisidir; bir yönetici bu yetkiyi devralıp
 * başka özel depoya yönlendiremez. Coolify API, GitHub App ile oluşturulmuş
 * mevcut bir uygulamanın kaynak türünü public/Gitea'ya dönüştürmez; bunun
 * yerine ayrı bir Gitea dağıtımı oluşturulmalıdır.
 */
export async function updateAdminPublicDeploymentSource(userId, deploymentId, input) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");

  const name = normalizeDeploymentName(input.name);
  const repoUrl = normalizeRepoUrl(input.repoUrl);
  const branch = normalizeBranch(input.branch);
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  const repoChanged = repoUrl !== deployment.repo_url;
  const branchChanged = branch !== deployment.branch;
  if ((repoChanged || branchChanged) && ["QUEUED", "BUILDING", "STARTING"].includes(deployment.status)) {
    throw new DeployError("SOURCE_MUTATION_BLOCKED", "Derleme sürerken depo veya dal değiştirilemez");
  }

  const internalGiteaSource = Boolean(internalGiteaCloneUrl(repoUrl));
  const githubToGitea = provider === "GITHUB" && internalGiteaSource;
  if (githubToGitea && (repoChanged || branchChanged)) {
    throw new DeployError(
      "REPOSITORY_CHANGE_UNSUPPORTED",
      "GitHub App uygulaması Gitea kaynağına yerinde dönüştürülemez; Gitea geçişini başlatın",
    );
  }
  if (provider !== "PUBLIC" && (repoChanged || branchChanged)) {
    throw new DeployError(
      "ADMIN_PRIVATE_SOURCE_FORBIDDEN",
      "Özel GitHub/GitLab kaynağı yönetici tarafından değiştirilemez",
    );
  }
  if (internalGiteaSource) {
    if (!(await internalGiteaAllowed(userId))) {
      throw new DeployError("INTERNAL_GIT_ACCESS_FORBIDDEN", "Bu kurum içi depoyu kullanma yetkiniz yok");
    }
  } else if (repoChanged) {
    try {
      const host = new URL(repoUrl).hostname.toLowerCase();
      if (host === "github.com") await github.assertPublicRepository(repoUrl);
      else if (host === "codeberg.org") await codeberg.assertPublicRepository(repoUrl);
      else await gitlab.assertPublicRepository(repoUrl);
    } catch (error) {
      if (error instanceof github.GitHubError || error instanceof gitlab.GitLabError) {
        throw new DeployError(error.code, error.message, rateLimitDetails(error));
      }
      if (error instanceof codeberg.CodebergError) throw new DeployError(error.code, error.message);
      throw error;
    }
  }

  const viaEngine = isEngine(deployment);
  if ((repoChanged || branchChanged) && viaEngine) {
    await runtime.applySource(deployment, { repoUrl: repoChanged ? repoUrl : undefined, branch });
  } else if (repoChanged || branchChanged) {
    await coolify.setApplicationSource(deployment.coolify_app_uuid, {
      repoUrl: repoChanged ? repositoryCloneUrl(repoUrl) : undefined,
      branch,
    });
    // Kurum içi Gitea push'ları yalnız imzalı webhook yolundan geçer; Coolify
    // native webhook'u burada açık kalırsa allowlist denetimi atlanır.
    await coolify.setApplicationAutoDeploy(deployment.coolify_app_uuid, !internalGiteaSource);
  }

  await withUser(userId, (tx) => tx`
    UPDATE deployments
    SET name = ${name}, repo_url = ${repoUrl}, branch = ${branch},
        source_provider = ${provider},
        source_project_id = ${deployment.source_project_id},
        source_installation_id = ${deployment.source_installation_id},
        auto_deploy = ${repoChanged || branchChanged ? !internalGiteaSource && !viaEngine : deployment.auto_deploy},
        updated_at = NOW()
    WHERE id = ${deploymentId}
  `);
  return findDeployment(userId, deploymentId);
}

const sourceMigrationOpenStates = ["BUILDING", "READY", "CUTTING_OVER"];

function migrationDomains(application, deployment) {
  if (deployment.exposure === "PRIVATE") return [];
  const domains = coolify.applicationMetadata(application).domains || [];
  if (domains.length) return domains;
  return [deployment.domain, deployment.custom_domain]
    .filter(Boolean)
    .map((value) => String(value));
}

async function findSourceMigration(userId, deploymentId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT * FROM deployment_source_migrations
    WHERE deployment_id = ${deploymentId}
    ORDER BY created_at DESC
    LIMIT 1
  `);
  return rows[0] || null;
}

/**
 * Coolify GitHub App kaynağını public/Gitea kaynağına yerinde çeviremiyor.
 * Bu yüzden önce alan adı olmayan bir aday kurulur; çalıştığı görüldükten sonra
 * alan adları tek kesitte adaya aktarılır. Eski uygulama silinmez, yalnız
 * durdurulur; gerektiğinde Coolify üzerinden incelenebilir.
 */
export async function startAdminGiteaSourceMigration(userId, deploymentId, input) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  if (isEngine(deployment)) throw new DeployError("REPOSITORY_CHANGE_UNSUPPORTED", "Bu proje yeni altyapıda çalışıyor; Gitea geçişi burada yapılamıyor, yeni proje oluşturun");
  if (["QUEUED", "BUILDING", "STARTING"].includes(deployment.status)) {
    throw new DeployError("SOURCE_MUTATION_BLOCKED", "Derleme sürerken kaynak geçirilemez");
  }
  if (!internalGiteaCloneUrl(normalizeRepoUrl(input.repoUrl))) {
    throw new DeployError("SOURCE_MIGRATION_TARGET_INVALID", "Geçiş hedefi kurum içi Gitea deposu olmalı");
  }
  if (!(await internalGiteaAllowed(userId))) {
    throw new DeployError("INTERNAL_GIT_ACCESS_FORBIDDEN", "Bu kurum içi depoyu kullanma yetkiniz yok");
  }
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  if (provider === "PUBLIC") {
    throw new DeployError("SOURCE_MIGRATION_UNNEEDED", "Bu kaynak zaten doğrudan düzenlenebilir");
  }
  const current = await findSourceMigration(userId, deploymentId);
  if (current && sourceMigrationOpenStates.includes(current.status)) {
    throw new DeployError("SOURCE_MIGRATION_IN_PROGRESS", "Bu dağıtım için zaten açık bir kaynak geçişi var");
  }

  const repoUrl = normalizeRepoUrl(input.repoUrl);
  const branch = normalizeBranch(input.branch);
  const service = await findService(userId, deployment.service_id);
  if (!service || service.status !== "ACTIVE" || service.payment_overdue) {
    throw new DeployError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }
  const serviceLock = await acquireServiceMutationLocks([service.id]);
  let candidateUuid = null;
  let migrationId = null;
  try {
    const [sourceApplication, { projectUuid, serverUuid }] = await Promise.all([
      coolify.getApplication(deployment.coolify_app_uuid),
      ensureProject(userId, service),
    ]);
    const settings = coolify.applicationBuildSettings(sourceApplication);
    const sourceDomains = migrationDomains(sourceApplication, deployment);
    if (!sourceDomains.length) {
      throw new DeployError("SOURCE_MIGRATION_DOMAIN_MISSING", "Geçirilecek alan adı bulunamadı");
    }
    const resourcePool = serviceResourcePoolActive(service);
    if (deployment.build_pack === "dockercompose") throw new DeployError("REPOSITORY_CHANGE_UNSUPPORTED", "Compose dağıtımı için kaynak aktarımı desteklenmiyor");
    const candidate = await coolify.createPublicApplication({
      projectUuid,
      serverUuid,
      name: `${buildSlug(deployment.name)}-gitea-${crypto.randomBytes(3).toString("hex")}`,
      repoUrl: repositoryCloneUrl(repoUrl),
      branch,
      ...settings,
      cpus: deployment.assigned_cpu,
      memoryMb: deployment.assigned_memory_mb,
      diskGb: deployment.assigned_disk_gb,
      resourcePool,
      ...(resourcePool ? { cgroupParent: serviceCgroupParent(service.id) } : {}),
      autoDeploy: false,
      exposure: deployment.exposure,
    });
    candidateUuid = candidate?.uuid;
    if (!candidateUuid) throw new DeployError("DEPLOY_ENGINE_ERROR", "Gitea aday uygulaması oluşturulamadı");

    const envs = await coolify.listEnvs(deployment.coolify_app_uuid);
    for (const env of Array.isArray(envs) ? envs : []) {
      // Coolify aynı anahtarı preview ortamı için de döndürür. Üretim adayı
      // yalnız normal ortamı almalı; preview kopyası ikinci POST'ta 409 verir.
      if (env?.is_preview) continue;
      if (typeof env?.key !== "string" || typeof env?.value !== "string") {
        throw new DeployError("SOURCE_MIGRATION_ENV_COPY_FAILED", "Mevcut ortam değişkenleri güvenle kopyalanamadı");
      }
      await coolify.setEnv(candidateUuid, env.key, env.value, {is_buildtime:env.is_buildtime===true,is_runtime:env.is_runtime!==false,is_literal:env.is_literal??true,is_multiline:env.is_multiline??env.value.includes("\n")});
    }
    const candidateApplication = await coolify.getApplication(candidateUuid);
    const candidateDomains = migrationDomains(candidateApplication, { domain: null, custom_domain: null });
    const [migration] = await withUser(userId, (tx) => tx`
      INSERT INTO deployment_source_migrations (
        deployment_id, user_id, candidate_app_uuid, source_repo_url, source_branch,
        source_domains, candidate_domains, status
      ) VALUES (
        ${deployment.id}, ${userId}, ${candidateUuid}, ${repoUrl}, ${branch},
        ${sourceDomains}, ${candidateDomains}, ${"BUILDING"}
      )
      RETURNING *
    `);
    migrationId = migration.id;
    await coolify.triggerDeploy(candidateUuid, { actorUserId:userId });
    return { ...migration, temporary_domain: candidateDomains[0] || null };
  } catch (error) {
    if (migrationId) {
      await withUser(userId, (tx) => tx`
        DELETE FROM deployment_source_migrations WHERE id = ${migrationId}
      `).catch(() => {});
    }
    if (candidateUuid) await coolify.deleteApplication(candidateUuid).catch(() => {});
    throw error;
  } finally {
    await releaseServiceMutationLocks(serviceLock.serviceIds, serviceLock.token);
  }
}

export async function getAdminSourceMigration(userId, deploymentId) {
  const migration = await findSourceMigration(userId, deploymentId);
  if (!migration || !sourceMigrationOpenStates.includes(migration.status)) return migration;
  const candidate = await coolify.getApplication(migration.candidate_app_uuid);
  const nextStatus = migration.status === "CUTTING_OVER"
    ? migration.status
    : coolify.applicationIsRunning(candidate) ? "READY" : "BUILDING";
  if (nextStatus !== migration.status) {
    await withUser(userId, (tx) => tx`
      UPDATE deployment_source_migrations SET status = ${nextStatus}, updated_at = NOW()
      WHERE id = ${migration.id}
    `);
  }
  return { ...migration, status: nextStatus, temporary_domain: migration.candidate_domains?.[0] || null };
}

export async function completeAdminSourceMigration(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  if (isEngine(deployment)) throw new DeployError("REPOSITORY_CHANGE_UNSUPPORTED", "Bu proje yeni altyapıda çalışıyor; Gitea geçişi burada tamamlanamıyor");
  const migration = await getAdminSourceMigration(userId, deploymentId);
  if (!migration) throw new DeployError("SOURCE_MIGRATION_NOT_FOUND", "Açık kaynak geçişi bulunamadı");
  if (migration.status !== "READY") {
    throw new DeployError("SOURCE_MIGRATION_NOT_READY", "Gitea adayı henüz çalışır durumda değil");
  }
  const domains = Array.isArray(migration.source_domains) ? migration.source_domains : [];
  if (!domains.length && deployment.exposure !== "PRIVATE") throw new DeployError("SOURCE_MIGRATION_DOMAIN_MISSING", "Geçirilecek alan adı bulunamadı");

  const serviceLock = await acquireServiceMutationLocks([deployment.service_id]);
  let sourceDomainsRemoved = false;
  let candidateDomainsSet = false;
  try {
    await withUser(userId, (tx) => tx`
      UPDATE deployment_source_migrations SET status = ${"CUTTING_OVER"}, updated_at = NOW()
      WHERE id = ${migration.id}
    `);
    await coolify.setApplicationDomains(deployment.coolify_app_uuid, []);
    sourceDomainsRemoved = true;
    await coolify.setApplicationDomains(migration.candidate_app_uuid, domains);
    candidateDomainsSet = true;
    await coolify.setApplicationAutoDeploy(migration.candidate_app_uuid, false);
    await withUser(userId, (tx) => tx`
      UPDATE deployments
      SET repo_url = ${migration.source_repo_url}, branch = ${migration.source_branch},
          coolify_app_uuid = ${migration.candidate_app_uuid}, source_provider = ${"PUBLIC"},
          source_project_id = NULL, source_installation_id = NULL,
          source_deploy_key_id = NULL, source_webhook_id = NULL,
          source_webhook_secret_hash = NULL, coolify_private_key_uuid = NULL,
          auto_deploy = TRUE, status = ${"LIVE"}, last_error = NULL, updated_at = NOW()
      WHERE id = ${deployment.id}
    `);
    await withUser(userId, (tx) => tx`
      UPDATE deployment_source_migrations
      SET status = ${"COMPLETED"}, completed_at = NOW(), updated_at = NOW()
      WHERE id = ${migration.id}
    `);
  } catch (error) {
    if (candidateDomainsSet) {
      await coolify.setApplicationDomains(migration.candidate_app_uuid, migration.candidate_domains || [])
        .catch((rollbackError) => console.error(`[deploy] Gitea aday alan adı geri alınamadı: ${rollbackError.message}`));
    }
    if (sourceDomainsRemoved) {
      await coolify.setApplicationDomains(deployment.coolify_app_uuid, domains)
        .catch((rollbackError) => console.error(`[deploy] eski alan adı geri alınamadı: ${rollbackError.message}`));
    }
    await withUser(userId, (tx) => tx`
      UPDATE deployment_source_migrations
      SET status = ${"FAILED"}, last_error = ${error.message}, updated_at = NOW()
      WHERE id = ${migration.id}
    `).catch(() => {});
    throw error;
  } finally {
    await releaseServiceMutationLocks(serviceLock.serviceIds, serviceLock.token);
  }
  await coolify.stopApplication(deployment.coolify_app_uuid).catch((error) => {
    console.warn(`[deploy] eski kaynak geçiş sonrası durdurulamadı: ${error.message}`);
  });
  return findDeployment(userId, deploymentId);
}

/** Ücretli özellikler açıkken proje ücretsiz pakete taşınmaz; hiçbir ayar sessizce silinmez, müşteri önce kendisi kapatır. */
async function assertNoPaidFeaturesForFreeMove(userId, deployment) {
  const [application, ports] = await Promise.all([
    coolify.getApplication(deployment.coolify_app_uuid),
    withUser(userId, (tx) => tx`SELECT 1 FROM public_port_allocations WHERE deployment_id = ${deployment.id}`),
  ]);
  const features = paidFeaturesInUse({
    deployment,
    previewAuth: application?.is_http_basic_auth_enabled === true,
    publicPort: ports.length > 0,
  });
  if (features.length) {
    throw new DeployError(
      "MOVE_TO_FREE_PAID_FEATURES",
      `Ücretsiz pakete taşımadan önce şunları kapatın: ${features.join(", ")}.`,
    );
  }
}

/**
 * Dağıtımı aynı müşterinin başka bir etkin konteyner hizmetine taşır.
 *
 * Sahiplik yalnız RLS'li sorgularla doğrulanır. Coolify kaynağı özel move
 * uç noktasıyla hedef projenin production ortamına alınır ve hedef hizmet
 * limitleri uygulanır. Sonraki adım başarısız olursa hem gerçek Coolify
 * ortamı hem çalışma limitleri eski hâline getirilir.
 */
export async function moveDeployment(userId, deploymentId, targetServiceId) {
  if (!UUID.test(String(targetServiceId || ""))) {
    throw new DeployError("TARGET_SERVICE_INVALID", "Hedef hizmet geçersiz");
  }

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  if (deployment.service_id === targetServiceId) return deployment;
  if (isEngine(deployment)) throw new DeployError("DEPLOYMENT_MOVE_UNSUPPORTED", "Yeni altyapıda çalışan proje henüz başka hizmete taşınamıyor");
  if (["QUEUED", "BUILDING", "STARTING"].includes(deployment.status)) {
    throw new DeployError("DEPLOYMENT_MOVE_BLOCKED", "Derleme sürerken dağıtım taşınamaz");
  }
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION") {
    throw new DeployError(
      "DEPLOYMENT_MOVE_UNSUPPORTED",
      "Çoklu konteyner bağlantı dağıtımları henüz başka hizmete taşınamaz",
    );
  }

  const actorId=authenticatedResourceActor() ?? userId;
  const [sourceService, targetService] = await Promise.all([
    findService(actorId, deployment.service_id),
    findService(actorId, targetServiceId),
  ]);
  if (!sourceService || !targetService) {
    throw new DeployError("TARGET_SERVICE_INVALID", "Hedef hizmet bulunamadı");
  }
  // Keep the project's source identity intact. Do not move it into a service
  // its original owner cannot access; this is sharing, not an ownership transfer.
  if (!(await findService(userId,targetService.id))) throw new DeployError("TARGET_SERVICE_SHARING_REQUIRED", "Projeyi oluşturan hesap da hedef hizmete erişebilmelidir");
  const sourceOwnerId=sourceService.user_id ?? userId;
  const targetOwnerId=targetService.user_id ?? userId;
  if (targetService.plan_kind !== "CONTAINER") {
    throw new DeployError("PLAN_NOT_DEPLOYABLE", "Hedef paket konteyner dağıtımını desteklemiyor");
  }
  if (targetService.status !== "ACTIVE" || targetService.payment_overdue) {
    throw new DeployError("SERVICE_INACTIVE", "Hedef hizmet etkin değil");
  }
  if (targetService.plan_id === FREE_PLAN_ID && sourceService.plan_id !== FREE_PLAN_ID) {
    await assertNoPaidFeaturesForFreeMove(userId, deployment);
  }
  const sourcePoolState = String(sourceService.resource_pool_state || "");
  const sourceDiskPoolState = String(sourceService.disk_pool_state || "");
  const sourceIsRecoverableError = sourcePoolState === "ERROR" &&
    !["ATTACHING", "ERROR"].includes(sourceDiskPoolState);
  const sourceBlocked = !sourceIsRecoverableError && serviceResourcePoolMutationsBlocked(sourceService);
  const targetBlocked = serviceResourcePoolMutationsBlocked(targetService);
  if (
    sourceBlocked || targetBlocked
  ) {
    const blockedService = targetBlocked ? targetService : sourceService;
    const error = new DeployError(
      "RESOURCE_POOL_MAINTENANCE",
      "Kaynak veya hedef hizmet kaynak havuzu doğrulanamadı. Hedef havuz sağlamsa bu dağıtım güvenli biçimde taşınabilir; diğer işlemler havuz onarılana kadar bekletilir.",
    );
    error.serviceId = blockedService.id;
    error.poolState = String(blockedService.resource_pool_state || blockedService.disk_pool_state || "ERROR");
    error.poolError = String(blockedService.resource_pool_error || blockedService.disk_pool_error || "").slice(0, 300);
    throw error;
  }
  const serviceLock = await acquireServiceMutationLocks([sourceService.id, targetService.id]);
  let reservation = null;
  let sourceEnvironmentUuid = null;
  let movedInCoolify = false;
  let didMoveInCoolify = false;
  let movedInDatabase = false;
  let moveBuildSlot = false;

  try {
    await acquireBuildSlot(userId, deploymentId);
    moveBuildSlot = true;
    const lockedDeployment = await findDeployment(userId, deploymentId);
    if (lockedDeployment.service_id !== sourceService.id || lockedDeployment.resource_move_source_service_id) {
      throw new DeployError("SERVICE_BUSY", "Dağıtımın hizmeti değişti; listeyi yenileyip tekrar deneyin");
    }
    reservation = await reserveCapacity(targetOwnerId, targetService);
    const targetShare = await applyServiceResourceShare(
      targetOwnerId,
      targetService,
      reservation.effectiveCount,
    );
    const [application, { projectUuid: targetProjectUuid, serverUuid: targetServerUuid }] = await Promise.all([
      coolify.getApplication(deployment.coolify_app_uuid),
      ensureProject(targetOwnerId, targetService),
    ]);
    // Ortam taşıması uygulamayı sunucusundan çıkarmaz; farklı sunuculu hizmetler arasında özel ağ kopardı.
    if (targetServerUuid !== coolify.serviceServerUuid(sourceService)) {
      throw new DeployError("CROSS_SERVER_MOVE_UNSUPPORTED", "Hizmetler farklı sunucularda; taşıma şimdilik desteklenmiyor");
    }
    sourceEnvironmentUuid = await coolify.resolveApplicationEnvironmentUuid(application, sourceService.coolify_project_uuid);
    if (!sourceEnvironmentUuid) {
      throw new DeployError("DEPLOY_ENGINE_MOVE_UNAVAILABLE", "VeraCore Engine kaynak ortamı bulunamadı");
    }
    const targetEnvironment = await coolify.ensureProjectEnvironment(targetProjectUuid);
    const dependencies = await managedLifecycleResources(userId, deploymentId);
    const dependencyMoves = await snapshotLinkedResourceMoves(coolify, dependencies, targetEnvironment.uuid);
    movedInCoolify = sourceEnvironmentUuid !== targetEnvironment.uuid;
    // Persist source/target identities before provider mutations. A timeout or
    // process restart must leave enough evidence for coordinated rollback.
    await withUser(userId, async (tx) => {
      await consumeCapacity(tx, reservation.id);
      await tx`
        UPDATE deployments
        SET service_id = ${targetService.id}, assigned_cpu = ${targetShare.cpus},
            assigned_memory_mb = ${targetShare.memoryMb}, assigned_disk_gb = ${targetShare.diskGb},
            resource_move_source_service_id = ${sourceService.id},
            resource_move_source_environment_uuid = ${sourceEnvironmentUuid},
            resource_move_dependencies = ${JSON.stringify(dependencyMoves)}::text::jsonb,
            resource_move_expires_at = NOW() + INTERVAL '20 minutes',
            resource_move_verified_at = NULL, resource_move_job_uuid = NULL,
            resource_move_requires_host_proof = ${targetShare.resourcePool},
            resource_move_rolling_back = FALSE, status = 'STARTING',
            -- Ücretsiz pakete taşınan projede otomatik dağıtım kapanır (Studio+ özelliği).
            auto_deploy = CASE WHEN ${targetService.plan_id === "container-free"} THEN FALSE ELSE auto_deploy END,
            resource_limits_applied_at = NOW(), updated_at = NOW()
        WHERE id = ${deploymentId}
      `;
    });
    movedInDatabase = true;
    reservation = null;
    if (movedInCoolify) {
      await coolify.moveApplication(deployment.coolify_app_uuid, targetEnvironment.uuid);
      didMoveInCoolify = true;
    }
    await moveLinkedResources(coolify, dependencyMoves);
    await coolify.setApplicationResourceLimits(deployment.coolify_app_uuid, targetShare);
    // The host permits the old, still limited source slice until the exact
    // replacement job finishes and every running container has target proof.
    const restart = await coolify.restartApplication(deployment.coolify_app_uuid);
    if (!restart?.deployment_uuid) throw new DeployError("DEPLOY_ENGINE_MOVE_UNAVAILABLE", "Taşıma yeniden başlatma kimliği alınamadı");
    await withUser(userId, tx => tx`UPDATE deployments
      SET resource_move_job_uuid=${restart.deployment_uuid}, updated_at=NOW() WHERE id=${deploymentId}`);
    // Taşıma yeni ortamda yeniden başlatma tetikler. Eski LIVE kaydını
    // korursak liste gerçek sağlayıcı durumunu yoklamaz ve erişilemeyen
    // uygulama "Yayında" görünür. STARTING, sonraki liste yenilemelerinin
    // sağlayıcıdan durumu uzlaştırmasını garanti eder.
    await setStatus(userId, deploymentId, "STARTING");
  } catch (error) {
    // An accepted restart can outlive an API timeout. Let the persisted move
    // monitor settle/cancel it before rollback, never race a queued job here.
    if (movedInDatabase) {
      console.error(`[deploy] taşıma izleyici tarafından uzlaştırılacak (${deploymentId}): ${error.message}`);
      throw error;
    }
    if (moveBuildSlot && !movedInDatabase) await releaseBuildSlot(userId, deploymentId);
    if (didMoveInCoolify) {
      await coolify.moveApplication(deployment.coolify_app_uuid, sourceEnvironmentUuid)
        .catch((rollbackError) => {
          console.error(`[deploy] Coolify ortam geri alımı başarısız: ${rollbackError.message}`);
        });
    }
    await releaseCapacity(targetOwnerId, reservation?.id);
    reservation = null;
    await reconcileServiceResources(sourceOwnerId, sourceService.id).catch((rollbackError) => {
      console.error(`[deploy] kaynak geri alımı başarısız: ${rollbackError.message}`);
    });
    await reconcileServiceResources(targetOwnerId, targetService.id).catch((rollbackError) => {
      console.error(`[deploy] hedef kaynak geri alımı başarısız: ${rollbackError.message}`);
    });
    throw error;
  } finally {
    await releaseCapacity(targetOwnerId, reservation?.id);
    await releaseServiceMutationLocks(serviceLock.serviceIds, serviceLock.token);
  }

  return findDeployment(userId, deploymentId);
}

async function setStatus(userId, deploymentId, status, extra = {}) {
  let becameLive = false;
  let liveAppUuid = null;
  let becameBuilding = false;
  let pendingDomainRestartUuid = null;
  const notify = await withUser(userId, async (tx) => {
    // Değişiklik yoksa satırı kilitlemeden ve yazmadan çık (bkz. status-noop.js).
    const [peek] = await tx`
      SELECT status, last_error, latest_build FROM deployments WHERE id = ${deploymentId}
    `;
    if (isNoopStatusChange(peek, status, extra, { transitional: TRANSITIONAL })) return null;

    const [before] = await tx`
      SELECT d.status, d.last_error, d.name, d.repo_url, d.last_deployed_at, d.quarantined_at, d.domain_restart_pending, d.coolify_app_uuid, d.runtime, u.email, u.build_failure_notifications,
             u.status AS user_status,
             EXISTS (SELECT 1 FROM services s JOIN plans p ON p.id = s.plan_id WHERE s.id = d.service_id
                       AND (s.is_trial OR p.monthly_price = 0)) AS free_plan
      FROM deployments d JOIN users u ON u.id = d.user_id
      WHERE d.id = ${deploymentId}
      FOR UPDATE OF d
    `;
    becameLive = status === "LIVE" && before?.status !== "LIVE" && extra.published === true;
    // Motor satırlarında Coolify kimliği kullanılmaz (güvenlik yaması kaydı, bekleyen yeniden başlatma, otomatik iyileştirme Coolify'dır).
    const coolifyBound = before?.runtime !== "ENGINE";
    liveAppUuid = coolifyBound ? (before?.coolify_app_uuid ?? null) : null;
    becameBuilding = status === "BUILDING" && before?.status !== "BUILDING";
    const runDomainRestart = shouldRunPendingDomainRestart({ before, status, published: extra.published });
    if (runDomainRestart && coolifyBound) pendingDomainRestartUuid = before.coolify_app_uuid ?? null;
    await tx`
      UPDATE deployments
      SET status = ${status},
          last_error = ${extra.lastError ?? null},
          latest_build = CASE WHEN ${TRANSITIONAL.has(status) && extra.preserveAttempt !== true} THEN NULL ELSE latest_build END,
          -- COALESCE olmadan her durum değişikliği tarihi siliyordu; yalnızca
          -- gerçekten yayına çıkıldığında güncellenmeli.
          last_deployed_at = COALESCE(${extra.deployedAt ?? null}, last_deployed_at),
          updated_at = NOW(),
          domain_restart_pending = CASE WHEN ${runDomainRestart} THEN FALSE ELSE domain_restart_pending END,
          -- Elle durdurma yalnız STOPPED'da sürer; Başlat/Yayınla/geri alma onu kaldırır (user-stop.js).
          stopped_by_user_at = CASE WHEN ${status !== "STOPPED"} THEN NULL ELSE stopped_by_user_at END,
          pending_commit = CASE WHEN ${status !== "STOPPED"} THEN NULL ELSE pending_commit END,
          pending_commit_at = CASE WHEN ${status !== "STOPPED"} THEN NULL ELSE pending_commit_at END
      WHERE id = ${deploymentId}
    `;
    return status === "FAILED" && (before?.status !== "FAILED" ||
      (extra.lastError === "runtime_crash_loop" && before?.last_error !== "runtime_crash_loop"))
      ? {
        email: before.email,
        name: before.name,
        firstBuild: !before.last_deployed_at,
        notifyCustomer: before.build_failure_notifications === true,
        abuseFlagged: abuseFlaggedForAdminMail(before),
        failureKind: extra.lastError === "runtime_crash_loop" ? "runtime" : extra.lastError === "runtime_unhealthy" ? "health" : "build",
        appUuid: coolifyBound ? (before.coolify_app_uuid ?? null) : null,
      }
      : null;
  });

  // Kısa süreli running/restarting geçişleri aynı arıza için e-posta yağdırmasın.
  let notifyAllowed = Boolean(notify);
  if (notify && notify.failureKind !== "build") {
    notifyAllowed = await redisClient.set(`deploy:runtime-alert:${deploymentId}`, "1", {
      NX: true, EX: 3600,
    }).then((result) => result === "OK").catch((error) => {
      console.warn(`[deploy] runtime bildirim kilidi alınamadı: ${error.message}`);
      return false;
    });
  }
  // Renew while the same runtime fault persists, not just when sending mail.
  // Brief running/restarting flaps must not reopen the alert after one hour.
  if (String(extra.lastError || "").startsWith("runtime_")) {
    await redisClient.expire(`deploy:runtime-alert:${deploymentId}`, 3600).catch((error) => {
      console.warn(`[deploy] runtime bildirim kilidi yenilenemedi: ${error.message}`);
    });
  }
  // Kod dışı bilinen neden (kilit dosyası vb.): ön kontrol ayarı düzeltip bir kez yeniden derler; e-posta gitmez.
  // Çalışma anı arızası: imaja bağımlılık güvenlik yaması uygulandıysa yamasız yeniden derlenir (build-auto-heal.js).
  if (notify?.appUuid) {
    const { startAutoHeal } = await import("./build-auto-heal.js");
    if (await startAutoHeal(notify.appUuid, { runtime: notify.failureKind !== "build" })) notifyAllowed = false;
  }
  // SMTP sorunu deployment durumunu veya panel yanıtını engellemez.
  if (notify && notifyAllowed) {
    const errorCode = notify.failureKind === "runtime" ? "RUNTIME_CRASH_LOOP"
      : notify.failureKind === "health" ? "RUNTIME_HEALTHCHECK_FAILED" : "BUILD_FAILED";
    const deployment = {
      id: deploymentId, name: notify.name, failureKind: notify.failureKind, errorCode,
      firstBuild: notify.firstBuild, failureReason: extra.failureReason ?? null,
    };
    // Kötüye kullanım işaretli hesapların (askıda, karantinada veya ücretsiz planda proxy adı taşıyan)
    // derleme hataları admin kutusunu doldurmasın: risk bildirimi ve /tiramisu kötüye kullanım sayfası yeterli.
    if (notify.abuseFlagged) {
      console.warn(`[mail] yönetici build hata bildirimi bastırıldı: deployment=${String(deploymentId).slice(0, 8)} reason=${notify.abuseFlagged}`);
    } else {
      void sendAdminDeploymentFailureMail({ deployment, customerEmail: notify.email })
        .catch((error) => console.warn(`[mail] yönetici build hata bildirimi gönderilemedi: ${error.message}`));
    }
    if (notify.notifyCustomer) {
      void sendDeploymentFailureMail({ to: notify.email, deployment })
        .catch((error) => console.warn(`[mail] müşteri build hata bildirimi gönderilemedi: ${error.message}`));
    }
  }
  // This is intentionally once per user (entity is null): the funnel asks
  // whether a user reached their first successful deploy, not how many ran.
  if (becameLive) {
    void recordMarketingEvent(userId, "first_deploy_succeeded");
    recordServerJourney(userId, "first_live_deploy");
    // Yönetici bildirimi: projenin ilk yayını başına tek e-posta; yeniden dağıtımda gelmez.
    void notifyProjectLive(deploymentId, { buildDurationMs: extra.buildDurationMs ?? null });
    // "Ne yaptık": bu yayında otomatik kapatılan güvenlik açıkları (derleme günlüğünden, yalnız sayılar).
    if (liveAppUuid) {
      void import("./build-preflight-gate.js").then(({ recordSecurityPatch }) => recordSecurityPatch(deploymentId, liveAppUuid))
        .catch((error) => console.warn(`[security-patch] kayıt başlatılamadı: ${error?.code ?? error?.message ?? error}`));
    }
  }
  if (becameBuilding) recordServerJourney(userId, "build_start");
  // Yeniden başlatma durum yanıtını geciktirmesin; hatayı kendi içinde yakalar ve bayrağı geri koyar.
  if (pendingDomainRestartUuid) void runPendingDomainRestart(userId, deploymentId, pendingDomainRestartUuid);
  // UPDATE RETURNING yalnız deployments sütunlarını içerir; panelin eylem
  // kararında gereken hizmet durumu ve gerçek admin rolü kaybolmasın.
  return findDeployment(userId, deploymentId);
}

async function syncApplicationMetadata(userId, deployment, application) {
  const metadata = coolify.applicationMetadata(application);
  const internal = internalMode();
  // A private app keeps its reserved public address without importing provider routes.
  const state = deriveFqdnState(application, {
    internal, currentDomain: deployment.domain, hasCustomDomain: Boolean(deployment.custom_domain),
    exposure: deployment.exposure, normalizeHost: normalizeCustomDomain,
  });
  const providerBuildPack = ["nixpacks", "railpack", "dockerfile", "dockercompose", "static"].includes(application?.build_pack)
    ? application.build_pack : null;
  const publicChange = internal ? publicDomainChange(deployment, state.publicDomain) : null;
  let publicChanged = await applyPublicDomainChange(userId, deployment, publicChange);
  if (internal && internalStaleCustomDomain(deployment, state)) {
    await withUser(userId, (tx) => tx`UPDATE deployments SET custom_domain = NULL, custom_domain_www = true, updated_at = NOW() WHERE id = ${deployment.id}`);
    console.log(`[drift] ${deployment.id}: Workspace'de yanlış içe alınan custom_domain temizlendi`);
    publicChanged = true;
  }
  if (state.domain === undefined && metadata.autoDeploy === undefined && !providerBuildPack) return publicChanged;
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  // Yönetilen GitHub/GitLab kaynaklarında Coolify'ın native anahtarı daima
  // kapalıdır; paneldeki auto_deploy bizim yetki kontrollü webhook'umuzu açar.
  const authorizedAutoDeploy = ["GITHUB", "GITLAB", "GITEA"].includes(provider) || internalGiteaCloneUrl(deployment.repo_url)
    ? undefined
    : metadata.autoDeploy;
  const discoveredCustomDomain = state.customDomain;
  const discoveredWww = state.customDomainWww;

  // Değişen bir şey yoksa yazma (sorgu ve updated_at gürültüsü olmasın; GET'ten de çağrılır).
  const unchanged = !discoveredCustomDomain
    && (state.domain === undefined || state.domain === deployment.domain)
    && (!providerBuildPack || providerBuildPack === deployment.build_pack)
    && (authorizedAutoDeploy === undefined || authorizedAutoDeploy === deployment.auto_deploy);
  if (unchanged) return publicChanged;

  try {
    await withUser(userId, (tx) => tx`
      UPDATE deployments
      SET domain = COALESCE(${state.domain ?? null}::text, domain),
          build_pack = COALESCE(${providerBuildPack}::text, build_pack),
          custom_domain_www = CASE WHEN custom_domain IS NULL AND ${discoveredCustomDomain}::text IS NOT NULL
                                   THEN ${discoveredWww}::boolean ELSE custom_domain_www END,
          custom_domain = COALESCE(custom_domain, ${discoveredCustomDomain}::text),
          auto_deploy = COALESCE(${authorizedAutoDeploy ?? null}::boolean, auto_deploy),
          updated_at = NOW()
      WHERE id = ${deployment.id}
    `);
  } catch (error) {
    // Coolify'da elle aynı alan adı birden fazla kaynağa yazılmışsa benzersiz
    // sahiplik kısıtını gevşetme; diğer metadata yine eşitlensin.
    if (error?.code !== "23505") throw error;
    console.warn(`[deploy] özel alan adı içe aktarılamadı (${deployment.id}): alan adı kullanımda`);
    await withUser(userId, (tx) => tx`
      UPDATE deployments
      SET domain = COALESCE(${state.domain ?? null}::text, domain),
          build_pack = COALESCE(${providerBuildPack}::text, build_pack),
          auto_deploy = COALESCE(${authorizedAutoDeploy ?? null}::boolean, auto_deploy),
          updated_at = NOW()
      WHERE id = ${deployment.id}
    `);
  }
  return true;
}

/**
 * Hizmet ACTIVE değilken (ödeme gecikmesi ya da deneme süresi bitimi
 * yüzünden askıda) yeni bir derleme ya da başlatma/yeniden başlatma
 * başlatılamaz — aksi hâlde askıya alma anlamsız kalır, kullanıcı kaynağı
 * kullanmaya devam eder. `createDeployment` bu kontrolü zaten yapıyordu
 * (bkz. yukarısı); burada `deploy`/`control` için de aynı kural uygulanıyor.
 * `stop` bilerek dışarıda: her zaman durdurulabilmeli.
 *
 * `deployment` parametresi `findDeployment`'ın döndürdüğü satır: hizmet
 * durumu zaten join ile geldiği için ayrıca sorgu atmıyor.
 */
export function assertServiceOperable(deployment) {
  if (deployment.quarantined_at || String(deployment.last_error || "").startsWith("RUNTIME_")) {
    throw new DeployError(
      "DEPLOYMENT_QUARANTINED",
      "Bu dağıtım güvenlik ihlali nedeniyle kilitlenmiştir. Yeniden başlatma ve otomatik dağıtım devre dışı bırakıldı; lütfen destek talebi açın.",
    );
  }
  if (deployment.resource_move_source_service_id) {
    throw new DeployError("SERVICE_BUSY", "Hizmet taşıması doğrulanıyor; lütfen tamamlanmasını bekleyin");
  }
  if (serviceResourcePoolMutationsBlocked({
    resource_pool_state: deployment.service_resource_pool_state,
    disk_pool_state: deployment.service_disk_pool_state,
  })) {
    throw new DeployError(
      "RESOURCE_POOL_MAINTENANCE",
      "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
    );
  }
  // Yönetici hesabının geçmişte ücretli açılmış kendi hizmeti ödeme cron'u
  // tarafından askıya alınmış olabilir. Bu hesaplar zaten MFA yönetim
  // kilidinden geçiyor; yalnızca böyle bir SUSPENDED hizmet için istisna
  // tanıyoruz. Deneme, iptal ve kalıcı kapatma asla bu yolla açılamaz.
  // Erişim jetonu (PAT/OAuth) isteklerinde bu istisna UYGULANMAZ: jeton yönetici kilidinden geçmedi.
  const adminSuspensionOverride =
    !isTokenRequest() &&
    deployment.user_is_admin === true &&
    deployment.service_status === "SUSPENDED" &&
    deployment.service_is_trial !== true;

  if (deployment.service_payment_overdue || (deployment.service_status !== "ACTIVE" && !adminSuspensionOverride)) {
    throw new DeployError(
      deployment.service_is_trial ? "TRIAL_PAYMENT_REQUIRED" : "SERVICE_SUSPENDED",
      deployment.service_is_trial
        ? "Deneme süreniz sona erdi; devam etmek için ödeme yapmanız gerekiyor"
        : "Hizmet askıya alınmış; devam etmek için ödeme yapmanız gerekiyor",
    );
  }
}

/**
 * Deneme/ücretsiz hesapların push kaynaklı günlük derleme tavanı (lib/push-build-cap.js).
 * Tek sorgu: kapsam (deneme veya ücretsiz plan; ücretli plan, yönetici hediyesi dahil, kapsam dışı),
 * hizmetin son 24 saatteki push DEPLOY sayısı (elle dağıtımın detail'i NULL; push'lar "GitHub push…"/"Gitea push…"),
 * ve bu dağıtım için son 1 saatte sınır olayı yazılıp yazılmadığı. Hata durumunda derleme serbest kalır.
 */
async function pushCapState(userId, deploymentId) {
  const [row] = await withUser(userId, (tx) => tx`
    SELECT (s.is_trial OR p.monthly_price = 0) AS capped,
           CASE WHEN (s.is_trial OR p.monthly_price = 0) THEN (
             SELECT COUNT(*)::int FROM deployment_events e JOIN deployments d2 ON d2.id = e.deployment_id
             WHERE e.user_id = ${userId} AND e.action = 'DEPLOY' AND e.created_at > NOW() - INTERVAL '24 hours'
               AND (e.detail LIKE 'GitHub push%' OR e.detail LIKE 'Gitea push%') AND d2.service_id = d.service_id
           ) ELSE 0 END AS push_count,
           EXISTS (SELECT 1 FROM deployment_events e WHERE e.user_id = ${userId} AND e.deployment_id = d.id
                     AND e.action = ${PUSH_RATE_LIMITED_ACTION}
                     AND e.created_at > NOW() - make_interval(secs => ${PUSH_RATE_LIMITED_EVENT_INTERVAL_S})) AS recently_limited,
           (SELECT u.email FROM users u WHERE u.id = d.user_id) AS customer_email,
           d.service_id
    FROM deployments d JOIN services s ON s.id = d.service_id JOIN plans p ON p.id = s.plan_id
    WHERE d.id = ${deploymentId}
  `);
  if (!row) return { capped: false, pushCount: 0, recentlyLimited: false };
  return { capped: row.capped === true, pushCount: Number(row.push_count) || 0, recentlyLimited: row.recently_limited === true, customerEmail: row.customer_email, serviceId: row.service_id };
}

/** @returns {Promise<boolean>} true: derleme başlatılabilir. false: günlük push tavanı aşıldı, olay yazıldı. */
async function pushBuildAllowed(userId, deploymentId) {
  let serviceId = null;
  const outcome = await checkPushBuildCap({
    cap: parsePushBuildCap(process.env.PUSH_BUILD_DAILY_CAP),
    loadState: async () => { const state = await pushCapState(userId, deploymentId); serviceId = state.serviceId ?? null; return state; },
    recordLimitedEvent: (note) => recordEvent(userId, deploymentId, PUSH_RATE_LIMITED_ACTION, "FINISHED", note),
    notifyAdmin: async ({ cap, pushCount, customerEmail }) => {
      // Hesap başına 24 saatte en fazla bir yönetici e-postası (deployment-risk-notification.js ile aynı kilit deseni).
      const key = `push-build-cap-alert:${userId}`;
      const accepted = await redisClient.set(key, "sending", { NX: true, EX: PUSH_RATE_LIMITED_ADMIN_ALERT_TTL_S });
      if (accepted !== "OK") return;
      try {
        const result = await sendAdminOperationalErrorMail({
          code: "PUSH_BUILD_DAILY_CAP", customerEmail, serviceId, poolState: "RATE_LIMITED",
          action: `push builds ${pushCount}/${cap} in 24h`,
          poolError: "Trial/free account reached the daily push-build cap; further pushes are not built until it resets.",
        });
        if (!result?.delivered) await redisClient.del(key).catch(() => {});
      } catch (error) {
        await redisClient.del(key).catch(() => {});
        throw error;
      }
    },
  });
  return outcome.allowed;
}

async function recordEvent(userId, deploymentId, action, status = "QUEUED", detail = null) {
  const [event] = await withUser(userId, (tx) => tx`
    INSERT INTO deployment_events (deployment_id, user_id, action, status, detail, finished_at)
    VALUES (${deploymentId}, ${userId}, ${action}, ${status}, ${detail}, ${status === "FINISHED" ? new Date() : null})
    RETURNING *
  `);
  // Hukuki arşiv: olay kaydı dağıtımla birlikte silinebilir (CASCADE); kopyası arşivde kalır.
  void captureDeploymentEvent(userId, deploymentId, event);
  return event;
}

/**
 * İlk derleme hiç başlatılamadı (güvenlik kapısı, karantina, tarama hatası, plan sınırı...).
 * INSERT anındaki QUEUED kalırsa kuyrukta "Sırada" görünür; nedeniyle birlikte sonlandırılır.
 * Karantinadaki proje STOPPED kalır (abuse-signals quarantineProject zaten durdurdu).
 */
export async function markFirstBuildNotStarted(userId, deploymentId, error) {
  const current = await findDeployment(userId, deploymentId);
  if (!firstBuildNeedsReason(current)) return current ?? null;
  const lastError = firstBuildFailureCode(error);
  return setStatus(userId, deploymentId, current.quarantined_at ? "STOPPED" : "FAILED", { lastError });
}

/** Ilk derlemesi hiç Coolify işine dönüşmemiş QUEUED satırı bu süreden sonra "başlatılamadı" sayılır. */
export const FIRST_BUILD_START_GRACE_MS = 15 * 60 * 1000;

/** Derlemeyi tetikler. */
export async function deploy(userId, deploymentId, { force = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  assertServiceOperable(deployment);
  if (deployment.adopted && deployment.coolify_resource_kind !== "SERVICE") throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  if(deployment.coolify_resource_kind === "SERVICE") {
    // Native Compose services have no application settings/cache endpoint.
    await coolify.startResource("SERVICE",deployment.coolify_app_uuid);
  } else {
    await assertDeploymentSourceAccess(userId, deployment, { repairLegacy: true });
    // Yeni konteyner eskinin yerine geçmeden önce son çalışma anı logları arşive.
    void captureRuntimeSnapshot(deployment, "pre-deploy");
    if (deployment.runtime === "ENGINE" && isEngine(deployment)) await runtime.deploy(deployment, { force, actorUserId:userId });
    else await coolify.triggerDeploy(deployment.coolify_app_uuid, { force, actorUserId:userId });
  }
  await recordEvent(userId, deploymentId, "DEPLOY");
  return setStatus(userId, deploymentId, "QUEUED");
}

/** Apply runtime-only environment changes without restarting linked databases. */
export async function applyRuntimeEnvironment(userId, deploymentId) {
  const deployment=await findDeployment(userId,deploymentId);
  if(!deployment)throw new DeployError("DEPLOYMENT_NOT_FOUND","Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertServiceOperable(deployment);
  if(deployment.coolify_resource_kind==="SERVICE")throw new DeployError("ENV_RUNTIME_UNSUPPORTED","Bu kaynak için yeniden dağıtımı kullanın");
  const lock=await acquireServiceMutationLocks([deployment.service_id]);
  try {
    const viaEngine=deployment.runtime==="ENGINE"&&isEngine(deployment);
    const history=viaEngine?await runtime.listBuilds(deployment):await coolify.listApplicationDeployments(deployment.coolify_app_uuid);
    const jobs=Array.isArray(history)?history:history?.deployments??[];
    if(jobs.some(j=>["queued","in_progress","running"].includes(j.status)))throw new DeployError("BUILD_IN_PROGRESS","Bu uygulamada işlem sürüyor");
    const {admitManualBuild}=await import("./manual-build-admission.js");
    await admitManualBuild(userId,async()=>{
      const result=viaEngine?await runtime.restart(deployment):await coolify.restartApplication(deployment.coolify_app_uuid);
      const jobUuid=result?.deployment_uuid??result?.deployments?.[0]?.deployment_uuid;
      if(!jobUuid)throw new DeployError("DEPLOY_ENGINE_MOVE_UNAVAILABLE","Yeniden başlatma kimliği alınamadı");
      return {deployments:[{deployment_uuid:viaEngine?runtime.manualBuildRef(deployment,jobUuid):jobUuid}]};
    });
    await recordEvent(userId,deploymentId,"RESTART").catch(()=>{});
    return await setStatus(userId,deploymentId,"QUEUED");
  } finally {await releaseServiceMutationLocks(lock.serviceIds,lock.token);}
}

/** Push yolları yalnız Coolify kimliğini bilir: satır motordaysa dağıtım kaydı, değilse null (bayrak kapalıyken ek sorgu yok). */
async function engineDeploymentOf(uuid) {
  const target = await runtime.engineRowByCoolifyUuid(uuid);
  if (!target) return null;
  const deployment = await findDeployment(target.user_id, target.deployment_id);
  // Kayıt okunamadıysa Coolify'a düşmek durmuş kopyayı derlerdi.
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  return deployment;
}

/** Tüm push yolları (GitHub/GitLab/Gitea/kurtarma) buradan geçer: elle durdurulmuş uygulama derlenmez, commit bekler. */
export async function queuePushBuild(uuid, { branch, commit }) {
  if (await holdPushIfStopped(uuid, commit)) return { deployments: [], ignored: true, reason: "STOPPED_BY_USER" };
  const deployment = await engineDeploymentOf(uuid);
  if (deployment) return runtime.deploy(deployment, { source: "PUSH", branch, ref: commit });
  return coolify.triggerDeploy(uuid, { source: "PUSH", branch });
}

/**
 * GitHub App'in merkezi webhook'undan gelen bir push'u aynı repo+dalı
 * kullanan bütün etkin deployment'lara dağıtır. Hedef çözümleme RLS'i dar
 * bir SECURITY DEFINER fonksiyonuyla aşar; istemciden kullanıcı/Coolify
 * kimliği alınmaz.
 */
export async function deployGitHubPush({ fullName, branch, installationId: webhookInstallationId, deliveryId, commit }) {
  const repoUrl = `https://github.com/${fullName}`;
  const targets = await sql`
    SELECT * FROM github_push_deployment_targets(${repoUrl}, ${branch}, ${webhookInstallationId})
  `;
  const result = { matched: targets.length, queued: 0, duplicates: 0, denied: 0, failed: 0 };
  const accessByUser = new Map();

  for (const target of targets) {
    const deliveryKey = `github:deploy-delivery:${deliveryId}:${target.deployment_id}`;
    let accepted;
    try {
      accepted = await redisClient.set(deliveryKey, "processing", { NX: true, EX: 300 });
    } catch (error) {
      console.error(`[github-webhook] teslimat kilidi alınamadı: ${error.message}`);
      result.failed += 1;
      continue;
    }
    if (accepted !== "OK") {
      result.duplicates += 1;
      continue;
    }

    try {
      let access = accessByUser.get(target.user_id);
      if (!access) {
        access = github.assertRepositoryAccess(target.user_id, repoUrl);
        accessByUser.set(target.user_id, access);
      }
      const repository = await access;
      if (installationId(repository.installationId) !== installationId(webhookInstallationId)) {
        result.denied += 1;
        await redisClient.del(deliveryKey).catch(() => {});
        continue;
      }
      // Motor satırında Coolify kaynak bağı yoktur; yetki yukarıda sağlayıcıdan doğrulandı.
      const coolifyInstallationId = (await engineDeploymentOf(target.coolify_app_uuid)) ? installationId(webhookInstallationId) : await coolify.applicationGitHubInstallationId(
        target.coolify_app_uuid,
      );
      if (coolifyInstallationId !== installationId(webhookInstallationId)) {
        result.denied += 1;
        await redisClient.del(deliveryKey).catch(() => {});
        continue;
      }
      if (!(await pushBuildAllowed(target.user_id, target.deployment_id))) {
        // Sağlayıcıya yine başarı döner (hook kapanmasın/yeniden denenmesin); aynı teslimat tekrar işlenmesin.
        result.rateLimited = (result.rateLimited ?? 0) + 1;
        await redisClient.set(deliveryKey, "rate-limited", { EX: 86_400 }).catch(() => {});
        continue;
      }
      const queued = await queuePushBuild(target.coolify_app_uuid, { branch, commit });
      if (queued.ignored) { await redisClient.del(deliveryKey).catch(() => {}); continue; }
      result.queued += 1;
      // Aynı GitHub teslimatının yeniden gönderilmesi ikinci build açmasın.
      await redisClient.set(deliveryKey, "queued", { EX: 86_400 }).catch((error) => {
        console.warn(`[github-webhook] teslimat kaydı uzatılamadı: ${error.message}`);
      });

      // Build zaten kuyruğa girdi; panel metadata'sı başarısız olursa aynı
      // commit'i yeniden deploy etmek yerine izleyici bir sonraki turda düzeltir.
      await recordEvent(target.user_id, target.deployment_id, "DEPLOY", "QUEUED", "GitHub push")
        .catch((error) => console.warn(`[github-webhook] olay kaydı yazılamadı: ${error.message}`));
      await setStatus(target.user_id, target.deployment_id, "BUILDING")
        .catch((error) => console.warn(`[github-webhook] deployment durumu güncellenemedi: ${error.message}`));
    } catch (error) {
      if (error instanceof github.GitHubError && [
        "GITHUB_NOT_CONNECTED",
        "GITHUB_RECONNECT_REQUIRED",
        "GITHUB_REPO_FORBIDDEN",
      ].includes(error.code)) {
        result.denied += 1;
        await redisClient.del(deliveryKey).catch(() => {});
        continue;
      }
      result.failed += 1;
      await redisClient.del(deliveryKey).catch(() => {});
      console.error(`[github-webhook] ${target.deployment_id} kuyruğa alınamadı: ${error.message}`);
    }
  }

  return result;
}

/** İmzalı Gitea push'u aynı repo+dalı kullanan yetkili dağıtımlara iletir. */
export async function deployGiteaPush({ fullName, branch, commit, deliveryId, signedRepositoryId = null }) {
  // Stored repo_url values use either the Internal public origin or the connector origin.
  const origins = [...new Set([process.env.INTERNAL_GITEA_PUBLIC_ORIGIN, giteaOAuth.origin()].filter(Boolean))];
  if (!origins.length) return { matched: 0, queued: 0, duplicates: 0, failed: 0 };
  const targetsById = new Map();
  for (const origin of origins) {
    const repoUrl = new URL(`/${fullName}`, origin).toString().replace(/\/$/, "");
    for (const target of await sql`SELECT * FROM gitea_push_deployment_targets_v2(${repoUrl}, ${branch}, ${internalMode()})`) {
      if (!giteaTargetMatchesSignedRepository(target, signedRepositoryId)) continue;
      targetsById.set(target.deployment_id, target);
    }
  }
  const targets = [...targetsById.values()];
  const result = { matched: targets.length, queued: 0, duplicates: 0, failed: 0 };
  for (const target of targets) {
    const key = `gitea:deploy-delivery:${deliveryId}:${target.deployment_id}`;
    try {
      const accepted = await redisClient.set(key, "processing", { NX: true, EX: 300 });
      if (accepted !== "OK") {
        result.duplicates += 1;
        continue;
      }
      const deployment = await findDeployment(target.user_id, target.deployment_id);
      if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND");
      await assertDeploymentSourceAccess(target.user_id, deployment, { repairLegacy: true });
      if (!(await pushBuildAllowed(target.user_id, target.deployment_id))) {
        result.rateLimited = (result.rateLimited ?? 0) + 1;
        await redisClient.set(key, "rate-limited", { EX: 86_400 }).catch(() => {});
        continue;
      }
      const queued = await queuePushBuild(target.coolify_app_uuid, { branch, commit });
      if (queued.ignored) { await redisClient.del(key); continue; }
      await redisClient.set(key, "queued", { EX: 86_400 }).catch((error) => {
        console.warn(`[gitea-webhook] teslimat kaydı uzatılamadı: ${error.message}`);
      });
      await recordEvent(target.user_id, target.deployment_id, "DEPLOY", "QUEUED", `Gitea push ${commit.slice(0, 7)}`)
        .catch((error) => console.warn(`[gitea-webhook] olay kaydı yazılamadı: ${error.message}`));
      await setStatus(target.user_id, target.deployment_id, "BUILDING")
        .catch((error) => console.warn(`[gitea-webhook] deployment durumu güncellenemedi: ${error.message}`));
      result.queued += 1;
    } catch (error) {
      result.failed += 1;
      await redisClient.del(key).catch(() => {});
      console.error(`[gitea-webhook] ${target.deployment_id} kuyruğa alınamadı: ${error.message}`);
    }
  }
  return result;
}

/**
 * GitHub teslimatı kaybolursa dal HEAD'i ile Coolify geçmişini karşılaştırıp
 * eksik build'i telafi eder. Webhook hızlı yol, bu işlev dayanıklılık ağıdır.
 */
const RECOVERY_KNOWN_TTL_S = 7 * 86_400;
export async function recoverMissedGitHubPushes(limit = 100) {
  const targets = await sql`SELECT * FROM github_auto_deploy_recovery_targets(${limit})`;
  const result = { checked: 0, queued: 0, skipped: 0, failed: 0 };
  // Tur başına tek /applications çağrısı; listede olmayan uygulama için getApplication'a düşülür.
  const applicationsByUuid = new Map();
  if (targets.length) {
    try {
      for (const app of await coolify.listApplications()) if (app?.uuid) applicationsByUuid.set(app.uuid, app);
    } catch (error) {
      console.warn(`[github-recovery] uygulama listesi alınamadı, tekil okumaya düşülüyor: ${error.message}`);
    }
  }

  for (const target of targets) {
    result.checked += 1;
    try {
      if (TRANSITIONAL.has(String(target.status || "").toUpperCase())) {
        result.skipped += 1;
        continue;
      }
      const engineDeployment = await engineDeploymentOf(target.coolify_app_uuid);
      await assertDeploymentSourceAccess(target.user_id, engineDeployment ?? {
        id: target.deployment_id,
        source_provider: "GITHUB",
        source_installation_id: target.source_installation_id,
        repo_url: target.repo_url,
        branch: target.branch,
        coolify_app_uuid: target.coolify_app_uuid,
      }, { application: applicationsByUuid.get(target.coolify_app_uuid) ?? null });
      const head = await github.branchHeadCommit(
        target.user_id,
        target.repo_url,
        target.branch,
      );
      if (!/^[0-9a-f]{40}$/i.test(head.sha)) {
        result.failed += 1;
        continue;
      }
      // Bu HEAD için geçmişte zaten build'li/kuyruklu olduğu doğrulandıysa Coolify'a hiç sorulmaz.
      const knownKey = `github:recovery-known:${target.deployment_id}`;
      const known = await redisClient.get(knownKey).catch(() => null);
      if (known && known.toLowerCase() === head.sha.toLowerCase()) {
        result.skipped += 1;
        continue;
      }
      const history = engineDeployment ? await runtime.listBuilds(engineDeployment) : await coolify.listApplicationDeployments(target.coolify_app_uuid);
      if (deploymentHistoryContainsCommit(history, head.sha)) {
        await redisClient.set(knownKey, head.sha, { EX: RECOVERY_KNOWN_TTL_S }).catch(() => {});
        result.skipped += 1;
        continue;
      }

      if (!(await pushBuildAllowed(target.user_id, target.deployment_id))) {
        result.skipped += 1;
        continue;
      }
      const lockKey = `github:deploy-reconcile:${target.deployment_id}:${head.sha}`;
      const accepted = await redisClient.set(lockKey, "processing", { NX: true, EX: 900 });
      if (accepted !== "OK") {
        result.skipped += 1;
        continue;
      }
      try {
        const queued = await queuePushBuild(target.coolify_app_uuid, { branch: target.branch, commit: head.sha });
        if (queued.ignored) {
          result.skipped += 1;
          await redisClient.del(lockKey);
          // Durdurulmuş uygulamada aynı HEAD her turda yeniden sorulmasın; Başlat zaten son commit'i derler.
          if (queued.reason === "STOPPED_BY_USER") await redisClient.set(knownKey, head.sha, { EX: RECOVERY_KNOWN_TTL_S }).catch(() => {});
          continue;
        }
        await redisClient.set(lockKey, "queued", { EX: 86_400 });
        await redisClient.set(knownKey, head.sha, { EX: RECOVERY_KNOWN_TTL_S }).catch(() => {});
        await recordEvent(
          target.user_id,
          target.deployment_id,
          "DEPLOY",
          "QUEUED",
          `GitHub push recovery ${head.shortSha}`,
        ).catch(() => {});
        await setStatus(target.user_id, target.deployment_id, "BUILDING").catch(() => {});
        result.queued += 1;
        console.info(`[github-recovery] ${target.deployment_id} ${head.shortSha} kuyruğa alındı`);
      } catch (error) {
        await redisClient.del(lockKey).catch(() => {});
        throw error;
      }
    } catch (error) {
      result.failed += 1;
      console.warn(`[github-recovery] ${target.deployment_id} kontrol edilemedi: ${error.message}`);
    }
  }
  return result;
}

// Gitea deposuna imzalı push-only webhook kurar; OAuth/PAT hatalarını DeployError'a çevirir.
async function createGiteaPushWebhook(userId, repositoryId, name) {
  if (!giteaOAuth.autoDeployConfigured()) {
    throw new DeployError("GITEA_AUTODEPLOY_UNAVAILABLE", "Gitea push webhook sunucu tarafında yapılandırılmamış");
  }
  try {
    const hook = await giteaOAuth.addPushWebhook(userId, repositoryId, name);
    if (!hook?.id) throw new DeployError("GITEA_SETUP_FAILED", "Gitea push webhook oluşturulamadı");
    return hook.id;
  } catch (error) {
    if (error instanceof giteaOAuth.GiteaOAuthError) throw new DeployError(error.code, error.message);
    throw error;
  }
}

// Mevcut hook'u depoya özel sırla günceller; Gitea'da silinmişse yenisini kurar.
async function refreshGiteaPushWebhook(userId, deployment) {
  const name = `DeployVera ${deployment.name}`;
  if (deployment.source_webhook_id) {
    try {
      await giteaOAuth.updatePushWebhook(userId, deployment.source_project_id, deployment.source_webhook_id);
      return deployment.source_webhook_id;
    } catch (error) {
      if (!(error instanceof giteaOAuth.GiteaOAuthError) || error.status !== 404) throw error;
    }
  }
  return createGiteaPushWebhook(userId, deployment.source_project_id, name);
}

/**
 * Managed providers use our authorized webhook and keep native triggering off.
 * Verify provider state (including ambiguous PATCH responses) before persisting
 * the panel/webhook preference. No build is queued by changing this setting.
 */
export async function setAutoDeploy(userId, deploymentId, enabled) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  if (enabled && (deployment.quarantined_at || String(deployment.last_error || "").startsWith("RUNTIME_"))) {
    throw new DeployError("DEPLOYMENT_QUARANTINED", "Güvenlik incelemesi nedeniyle kilitlenmiş dağıtımda otomatik dağıtım açılamaz");
  }
  if (enabled && deployment.plan_id === "container-free") {
    throw new DeployError("AUTO_DEPLOY_FREE_FORBIDDEN", "Otomatik Git push dağıtımı Studio ve üzeri ücretli paketlerde açılır.");
  }
  // Panel herkese açık kaynakta düğmeyi kapatır: depoya webhook kurulamaz; Coolify'ın yerel tetikleyicisi
  // (disableNativeManagedAutoDeploy'un kapattığı yol) doğrudan API çağrısıyla da açılmamalı.
  const toggleBlock = autoDeployToggleBlock({
    provider: deployment.source_provider, enabled,
    managedLegacyGitea: Boolean(internalGiteaCloneUrl(deployment.repo_url)),
    resourceKind: deployment.coolify_resource_kind,
  });
  if (toggleBlock) {
    throw new DeployError(toggleBlock, "Otomatik dağıtım bu kaynakta kullanılamaz; bağlı GitHub, GitLab ya da Gitea deposu gerekir.");
  }

  if (enabled) await assertDeploymentSourceAccess(userId, deployment, { repairLegacy: true });

  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  if (provider === "GITEA" && enabled) {
    // Yeniden etkinleştirme hook'u depoya özel sırla günceller; hook yoksa ya da Gitea'dan silinmişse yeniden kurar.
    const webhookId = await refreshGiteaPushWebhook(userId, deployment);
    if (webhookId !== deployment.source_webhook_id) {
      await withUser(userId, (tx) => tx`
        UPDATE deployments SET source_webhook_id = ${webhookId}, updated_at = NOW()
        WHERE id = ${deploymentId}
      `);
    }
  }
  const managedAutoDeploy = ["GITHUB", "GITLAB", "GITEA"].includes(provider) || (provider !== "GITEA" && Boolean(internalGiteaCloneUrl(deployment.repo_url)));
  // Motorun kendi webhook'u yok: push'u panelin webhook'u karşılar ve yalnız aşağıdaki sütuna bakar.
  if (!isEngine(deployment)) await coolify.setApplicationAutoDeploy(
    deployment.coolify_app_uuid,
    managedAutoDeploy ? false : enabled,
  );
  await withUser(userId, (tx) => tx`
    UPDATE deployments SET auto_deploy = ${Boolean(enabled)}, updated_at = NOW()
    WHERE id = ${deploymentId}
  `);
  return findDeployment(userId, deploymentId);
}

/** Eski kayıtların Coolify-native webhook yolunu açılışta kapatır. */
const NATIVE_AUTODEPLOY_VERIFIED_TTL_S = 6 * 3600;
export async function disableNativeManagedAutoDeploy() {
  const targets = await sql`SELECT * FROM managed_source_native_auto_deploy_targets()`;
  const giteaOrigin = configuredRepositoryOrigin("INTERNAL_GITEA_PUBLIC_ORIGIN");
  if (giteaOrigin) {
    const giteaTargets = await sql`
      SELECT * FROM internal_gitea_native_auto_deploy_targets(${giteaOrigin.origin})
    `;
    targets.push(...giteaTargets);
  }
  const result = { checked: targets.length, disabled: 0, skipped: 0, failed: 0 };
  for (const target of targets) {
    // Sık yeniden başlatmada (her deploy) aynı ~50 uygulamayı yeniden GET'lememek için
    // doğrulanmış kapalı durumu 6 sa Redis'te tut; süre dolunca yeniden doğrulanır.
    const verifiedKey = `deploy:native-autodeploy-off:${target.coolify_app_uuid}`;
    if (await redisClient.get(verifiedKey).catch(() => null)) { result.skipped += 1; continue; }
    try {
      await coolify.setApplicationAutoDeploy(target.coolify_app_uuid, false);
      await redisClient.set(verifiedKey, "1", { EX: NATIVE_AUTODEPLOY_VERIFIED_TTL_S }).catch(() => {});
      result.disabled += 1;
    } catch (error) {
      result.failed += 1;
      console.warn(
        `[deploy-authz] native auto deploy kapatılamadı (${target.deployment_id}): ${error.message}`,
      );
    }
  }
  return result;
}

/**
 * 061 öncesindeki GitHub kayıtlarını müşterinin güncel OAuth erişimiyle
 * yeniden bağlar. Erişim kanıtlanmadan auto_deploy hiçbir koşulda açılmaz.
 */
export async function reauthorizeLegacyGitHubDeployments() {
  const targets = await sql`SELECT * FROM legacy_github_authorization_targets()`;
  const result = { checked: targets.length, enabled: 0, skipped: 0, denied: 0, failed: 0 };
  for (const target of targets) {
    try {
      // SQL işlevi auto_deploy'u kapalı her GitHub kaydını döndürür. Yalnız 061'in kapattığı (kurulum
      // kimliği boş) kayıtlar açılır; kullanıcının, karantinanın ya da ücretsiz paketin kapattığı ayar kalır.
      const current = await findDeployment(target.user_id, target.deployment_id);
      if (!legacyAutoDeployRestorable(current)) {
        result.skipped += 1;
        continue;
      }
      // Kaynağı bağlamadan önce Coolify'ın doğrudan webhook yolunu kesin olarak
      // kapat. Bu çağrı başarısız olursa kayıt legacy listesinde kalır ve bir
      // sonraki açılışta güvenli biçimde yeniden denenebilir.
      if (!isEngine(current)) await coolify.setApplicationAutoDeploy(target.coolify_app_uuid, false);
      await assertDeploymentSourceAccess(target.user_id, isEngine(current) ? current : {
        id: target.deployment_id,
        source_provider: "GITHUB",
        source_installation_id: target.source_installation_id,
        repo_url: target.repo_url,
        branch: target.branch,
        coolify_app_uuid: target.coolify_app_uuid,
      }, { repairLegacy: true });
      const updated = await withUser(target.user_id, (tx) => tx`
        UPDATE deployments
        SET auto_deploy = TRUE, updated_at = NOW()
        WHERE id = ${target.deployment_id}
          AND source_provider = 'GITHUB'
          AND source_installation_id IS NOT NULL
        RETURNING id
      `);
      if (updated.length === 1) result.enabled += 1;
      else result.failed += 1;
    } catch (error) {
      if (error instanceof DeployError && [
        "GITHUB_NOT_CONNECTED",
        "GITHUB_RECONNECT_REQUIRED",
        "GITHUB_REPO_FORBIDDEN",
      ].includes(error.code)) {
        result.denied += 1;
        continue;
      }
      result.failed += 1;
      console.warn(
        `[deploy-authz] eski GitHub kaydı yeniden yetkilendirilemedi ` +
        `(${target.deployment_id}): ${error.message}`,
      );
    }
  }
  const verifiedEnabled = await sql`SELECT * FROM github_auto_deploy_recovery_targets(100)`;
  result.verifiedEnabled = verifiedEnabled.length;
  return result;
}

function assertCustomDomainTarget(deployment) {
  if (deployment.exposure === "PRIVATE") {
    throw new DeployError("PRIVATE_DOMAIN_FORBIDDEN", "Alan adı bağlamak için internet erişimini açın");
  }
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() === "SERVICE") {
    throw new DeployError("CUSTOM_DOMAIN_UNSUPPORTED", "Bu kaynak türünde özel alan adı desteklenmiyor");
  }
  if (!deployment.domain || !deployment.coolify_app_uuid) {
    throw new DeployError("CUSTOM_DOMAIN_UNSUPPORTED", "Dağıtımın yönetilen alan adı bulunamadı");
  }
}

/**
 * Özel alan adı bağlanamama nedeni (saf kural): TRIAL | PRIVATE | UNSUPPORTED |
 * SERVICE_INACTIVE, uygunsa null. assert* fonksiyonları ve aday listesi aynı
 * kuralı kullanır.
 */
export function customDomainIneligibility(deployment) {
  if (deployment.exposure === "PRIVATE") return "PRIVATE";
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() === "SERVICE") return "UNSUPPORTED";
  if (!deployment.domain || !deployment.coolify_app_uuid) return "UNSUPPORTED";
  if (deployment.service_is_trial === true) return "TRIAL";
  if (deployment.plan_id === "container-free" && !deployment.custom_domain) return "FREE_PLAN";
  try {
    assertServiceOperable(deployment);
  } catch (error) {
    if (error instanceof DeployError) return "SERVICE_INACTIVE";
    throw error;
  }
  return null;
}

function assertCustomDomainEligible(deployment) {
  assertCustomDomainTarget(deployment);
  const reason = customDomainIneligibility(deployment);
  if (reason === "TRIAL") {
    throw new DeployError(
      "CUSTOM_DOMAIN_TRIAL_FORBIDDEN",
      "Özel alan adı 14 günlük deneme paketinde kullanılamaz",
    );
  }
  if (reason === "FREE_PLAN") {
    throw new DeployError(
      "CUSTOM_DOMAIN_FREE_FORBIDDEN",
      "Özel alan adı Studio ve üzeri planlarda kullanılabilir. Studio'ya geçerek özel alan adınızı bağlayabilirsiniz.",
    );
  }
  assertServiceOperable(deployment);
}

function parseIncludeWww(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new DeployError("CUSTOM_DOMAIN_INVALID", "includeWww true ya da false olmalı");
  }
  return value;
}

const rowIncludeWww = (deployment) => deployment.custom_domain_www !== false;

function settingsFromProvider(application, envs) {
  const pack = application.build_pack === "railpack" ? "railpack" : "nixpacks";
  const version = (...keys) => {
    const raw = String(keys.map(key => envs.find(env => !env.is_preview && env.key === key)?.value).find(Boolean) || "auto");
    return raw === "auto" || /^\d+(?:\.\d+){0,2}$/.test(raw) ? raw : "custom";
  };
  return {
    ...coolify.applicationBuildSettings(application),
    nodeVersion: version(versionEnvKey(pack, "node")),
    phpVersion: version("DEPLOYVERA_PHP_VERSION", "NIXPACKS_PHP_VERSION"),
    pythonVersion: version(versionEnvKey(pack, "python")),
    dependencyPatch: !dependencyPatchOff(envs),
    composeFile: application.build_pack === "dockercompose" ? application.docker_compose_location : undefined,
    installCommand: application.install_command || "",
    buildCommand: application.build_command || "",
    startCommand: application.start_command || "",
  };
}

// Otomatik güvenlik yaması anahtarı: DEPLOYVERA_DEPENDENCY_PATCH=0 kapalı, yok ya da başka değer açık (os-package-update.py ile aynı).
// settingsFromProvider ile aynı bölümde: build-settings smoke bu bölümü kesip vm içinde çalıştırıyor.
function dependencyPatchOff(envs) {
  return envs.some(env => !env.is_preview && env.key === "DEPLOYVERA_DEPENDENCY_PATCH" && String(env.value).trim() === "0");
}

function assertBuildSettingsTarget(deployment) {
  if (String(deployment.coolify_resource_kind || "APPLICATION") !== "APPLICATION" || !deployment.coolify_app_uuid) {
    throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Bu kaynakta derleme ayarları panelden değiştirilemiyor");
  }
}

export function normalizeBuildSettings(input, currentBuildPack, { allowRootPublish = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new DeployError("BUILD_SETTINGS_INVALID", "Ayarlar geçersiz");
  if (!BUILD_PACKS.has(currentBuildPack) || currentBuildPack === "dockercompose") throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Bu derleme yöntemi panelden düzenlenemiyor");
  // Derleme yöntemi yalnız otomatik (Nixpacks/Railpack) ile Dockerfile arasında değiştirilebilir.
  // Statik paket ve Compose ayrı akışlardır; istemci yöntemi göndermezse mevcut yöntem korunur.
  const switchable = new Set(["nixpacks", "railpack", "dockerfile"]);
  // Nixpacks'e geçiş istenirse Railpack uygulanır (PHP sürümü seçilmediyse); mevcut Nixpacks projesi yöntemini korur, göçü sunucu tarafında yapılır.
  const requestedPack = input.buildPack === undefined ? currentBuildPack : String(input.buildPack);
  const wantsPhp = input.phpVersion !== "keep" && Boolean(normalizePhpVersion(input.phpVersion));
  const buildPack = requestedPack === "nixpacks" && currentBuildPack !== "nixpacks" && !wantsPhp ? "railpack" : requestedPack;
  if (buildPack !== currentBuildPack && !(switchable.has(buildPack) && switchable.has(currentBuildPack))) throw new DeployError("BUILD_PACK_CHANGE_UNSUPPORTED", "Derleme yöntemi bu şekilde değiştirilemiyor");
  if (typeof input.isStatic !== "boolean") throw new DeployError("BUILD_SETTINGS_INVALID", "Statik site seçimi geçersiz");
  const isStatic = input.isStatic;
  if (isStatic && !STATIC_BUILD_PACKS.has(buildPack)) throw new DeployError("STATIC_BUILD_PACK_INVALID", "Statik site modu bu derleme yönteminde desteklenmiyor");
  const port = isStatic ? 80 : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DeployError("PORT_INVALID", "Port 1-65535 aralığında tam sayı olmalı");
  const nodeVersion = input.nodeVersion === "keep" ? "keep" : normalizeNodeVersion(input.nodeVersion);
  const phpVersion = input.phpVersion === "keep" ? "keep" : normalizePhpVersion(input.phpVersion);
  const pythonVersion = input.pythonVersion === "keep" ? "keep" : normalizePythonVersion(input.pythonVersion);
  const chosen = value => value && value !== "keep";
  if (!AUTO_BUILD_PACKS.has(buildPack) && (chosen(nodeVersion) || chosen(phpVersion) || chosen(pythonVersion))) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Sürüm seçimi Nixpacks veya Railpack ile kullanılabilir; Dockerfile sürümünü deponuzda değiştirin");
  if (buildPack === "railpack" && chosen(phpVersion)) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "PHP sürüm seçimi Nixpacks ile kullanılabilir");
  if (phpVersion && isStatic) throw new DeployError("PHP_STATIC_INVALID", "PHP uygulaması için statik site modunu kapatın");
  return { buildPack, buildPackChanged: buildPack !== currentBuildPack, port, isStatic, nodeVersion: nodeVersion || "auto", phpVersion: phpVersion || "auto", pythonVersion: pythonVersion || "auto",
    publishDirectory: isStatic ? normalizePublishDirectory(input.publishDirectory, { allowRoot: allowRootPublish }) : "/dist",
    ...sourceLocationFor(input, buildPack),
    installCommand: normalizeBuildCommand(input.installCommand, "installCommand") || "",
    buildCommand: normalizeBuildCommand(input.buildCommand, "buildCommand") || "",
    startCommand: normalizeBuildCommand(input.startCommand, "startCommand") || "" };
}

export async function getDeploymentBuildSettings(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  assertBuildSettingsTarget(deployment);
  if (isEngine(deployment)) return engineBuildSettings(deployment);
  const [application, envs] = await Promise.all([coolify.getApplication(deployment.coolify_app_uuid), coolify.listEnvs(deployment.coolify_app_uuid)]);
  if (application.build_pack !== "dockercompose" && (!BUILD_PACKS.has(String(application.build_pack)) || application.settings?.is_container_label_readonly_enabled === false)) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Özel proxy yapılandırması panelden düzenlenemiyor");
  return settingsFromProvider(application, Array.isArray(envs) ? envs : []);
}

/** Otomatik güvenlik yamasını açar/kapatır; depolama ortam değişkeni (otomatik onarım da aynısını yazar). Yeni derlemede etkili olur. */
export async function setDependencyPatch(userId, deploymentId, enabled) {
  if (typeof enabled !== "boolean") throw new DeployError("BUILD_SETTINGS_INVALID", "Ayarlar geçersiz");
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertBuildSettingsTarget(deployment); assertServiceOperable(deployment);
  if (isEngine(deployment)) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Otomatik güvenlik yaması yeni altyapıda henüz yok");
  const envs = await coolify.listEnvs(deployment.coolify_app_uuid);
  const current = (Array.isArray(envs) ? envs : []).filter(env => env.key === "DEPLOYVERA_DEPENDENCY_PATCH");
  if (enabled) for (const env of current) await coolify.deleteEnv(deployment.coolify_app_uuid, env.uuid);
  // Derleme zamanı: otomatik onarımla aynı kapsam; değişince Coolify aynı commit'i yamalı etiketi yeniden kullanmadan derler.
  else await coolify.setEnv(deployment.coolify_app_uuid, "DEPLOYVERA_DEPENDENCY_PATCH", "0", { is_buildtime: true, is_runtime: false, is_literal: true });
  return { dependencyPatch: enabled };
}

/** Motor satırının derleme ayarları. Değerler okunamadığı için tanımlı sürüm değişkeni "custom" görünür. */
async function engineBuildSettings(deployment) {
  const [application, envs] = await Promise.all([runtime.applicationView(deployment), runtime.listEnvEntries(deployment)]);
  return { ...settingsFromProvider(application, envs.map((env) => ({ ...env, value: "custom" }))), dependencyPatch: false };
}

async function updateEngineBuildSettings(userId, deployment, input) {
  const lock = await acquireServiceMutationLocks([deployment.service_id]);
  let slot = false;
  try {
    await acquireBuildSlot(userId, deployment.id); slot = true;
    const before = await engineBuildSettings(deployment);
    const settings = normalizeBuildSettings(withoutUnchangedSourceLocation(input, before), before.buildPack, { allowRootPublish: deployment.source_provider === "PUBLIC" });
    if (settings.buildPack === "nixpacks" || !["auto", "keep"].includes(settings.phpVersion)) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "PHP sürüm seçimi yeni altyapıda henüz yok");
    if (settings.installCommand || settings.buildCommand || settings.startCommand) {
      throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Özel kurulum, derleme ve başlatma komutu yeni altyapıda henüz yok; komutları depodaki Dockerfile ile belirleyin");
    }
    const builds = await runtime.listBuilds(deployment);
    if (builds.some((build) => ["queued", "in_progress"].includes(build.status))) throw new DeployError("BUILD_IN_PROGRESS", "Derleme bitince ayarları değiştirin");
    const versions = AUTO_BUILD_PACKS.has(settings.buildPack) ? [["node", settings.nodeVersion], ["python", settings.pythonVersion]] : [];
    const set = {}, unset = [];
    for (const [language, value] of versions) {
      const key = versionEnvKey(settings.buildPack, language);
      if (value === "auto" && before[`${language}Version`] !== "auto") unset.push(key);
      else if (!["auto", "keep"].includes(value)) set[key] = { value, scope: "build" };
    }
    // Değişken yazılamıyorsa hiçbir ayar yarım uygulanmasın diye önce o denenir.
    if (unset.length || Object.keys(set).length) await runtime.changeEnv(deployment, { set, unset });
    await runtime.applyBuildSettings(deployment, settings);
    await withUser(userId, tx => tx`UPDATE deployments SET port = ${settings.port}, build_pack = ${settings.buildPack}, updated_at = NOW() WHERE id = ${deployment.id}`);
    return await engineBuildSettings(deployment);
  } finally {
    if (slot) await releaseBuildSlot(userId, deployment.id);
    await releaseServiceMutationLocks(lock.serviceIds, lock.token);
  }
}

export async function updateDeploymentBuildSettings(userId, deploymentId, input) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertBuildSettingsTarget(deployment); assertServiceOperable(deployment);
  if (isEngine(deployment)) return updateEngineBuildSettings(userId, deployment, input);
  const lock = await acquireServiceMutationLocks([deployment.service_id]);
  let slot = false, restoreAuto = false, before = null, envs = [], application = null, changed = false, buildPackChanged = false;
  try {
    await acquireBuildSlot(userId, deploymentId); slot = true;
    const migration = await findSourceMigration(userId, deploymentId);
    if (migration && sourceMigrationOpenStates.includes(migration.status)) throw new DeployError("BUILD_IN_PROGRESS", "Kaynak taşıma tamamlanınca ayarları değiştirin");
    [application, envs] = await Promise.all([coolify.getApplication(deployment.coolify_app_uuid), coolify.listEnvs(deployment.coolify_app_uuid)]);
    if (application.settings?.is_container_label_readonly_enabled === false) throw new DeployError("BUILD_SETTINGS_UNSUPPORTED", "Özel proxy yapılandırması panelden düzenlenemiyor");
    before = settingsFromProvider(application, envs);
    const settings = normalizeBuildSettings(withoutUnchangedSourceLocation(input, before), before.buildPack, { allowRootPublish: deployment.source_provider === "PUBLIC" || deployment.source_provider === "ZIP" });
    buildPackChanged = settings.buildPackChanged;
    if (application.settings?.is_auto_deploy_enabled === true) { await coolify.setApplicationAutoDeploy(deployment.coolify_app_uuid, false); restoreAuto = true; }
    const history = await coolify.listApplicationDeployments(deployment.coolify_app_uuid);
    const builds = Array.isArray(history) ? history : history?.deployments || [];
    if (builds.some(build => ["queued", "in_progress"].includes(String(build.status).toLowerCase()))) throw new DeployError("BUILD_IN_PROGRESS", "Derleme bitince ayarları değiştirin");
    changed = true;
    await coolify.setApplicationBuildSettings(deployment.coolify_app_uuid, settings, deployment.exposure === "PRIVATE" ? "" : application.fqdn);
    if (AUTO_BUILD_PACKS.has(settings.buildPack)) {
      const live = key => envs.filter(env => !env.is_preview && env.key === key);
      const pairs = [["node", settings.nodeVersion], ["python", settings.pythonVersion]];
      for (const [language, value] of pairs) {
        const key = versionEnvKey(settings.buildPack, language);
        // Nixpacks <-> Railpack geçişinde diğer yöntemin değişkeni silinir; "keep" ise değeri yeni ada taşınır.
        const oldKey = before.buildPack !== settings.buildPack ? versionEnvKey(before.buildPack, language) : undefined;
        const carried = oldKey && oldKey !== key ? live(oldKey)[0]?.value : undefined;
        if (value === "keep") { if (carried) await coolify.setEnv(deployment.coolify_app_uuid, key, carried); }
        else if (value && value !== "auto") await coolify.setEnv(deployment.coolify_app_uuid, key, value);
        else for (const env of live(key)) await coolify.deleteEnv(deployment.coolify_app_uuid, env.uuid);
        if (carried) for (const env of live(oldKey)) await coolify.deleteEnv(deployment.coolify_app_uuid, env.uuid);
      }
      if (settings.buildPack === "nixpacks" && settings.phpVersion !== "keep") {
        for (const env of live("NIXPACKS_PHP_VERSION")) await coolify.deleteEnv(deployment.coolify_app_uuid, env.uuid);
        if (settings.phpVersion && settings.phpVersion !== "auto") await coolify.setEnv(deployment.coolify_app_uuid, "DEPLOYVERA_PHP_VERSION", settings.phpVersion);
        else for (const env of live("DEPLOYVERA_PHP_VERSION")) await coolify.deleteEnv(deployment.coolify_app_uuid, env.uuid);
      }
    }
    const [confirmedApplication, confirmedEnvs] = await Promise.all([coolify.getApplication(deployment.coolify_app_uuid), coolify.listEnvs(deployment.coolify_app_uuid)]);
    const confirmed = settingsFromProvider(confirmedApplication, confirmedEnvs);
    if (confirmed.buildPack !== settings.buildPack || confirmed.port !== settings.port || confirmed.isStatic !== settings.isStatic ||
        ["installCommand", "buildCommand", "startCommand"].some(key => confirmed[key].trim() !== settings[key]) ||
        ["baseDirectory", "dockerfileLocation"].some(key => settings[key] !== undefined && confirmed[key] !== settings[key]) ||
        (AUTO_BUILD_PACKS.has(settings.buildPack) && ["nodeVersion", "phpVersion", "pythonVersion"].some(key => !(key === "phpVersion" && settings.buildPack !== "nixpacks") && settings[key] !== "keep" && confirmed[key] !== settings[key]))) {
      throw new DeployError("BUILD_SETTINGS_NOT_APPLIED", "Sağlayıcı ayarları doğrulanamadı; ayarları yenileyip kontrol edin");
    }
    await withUser(userId, tx => tx`UPDATE deployments SET port = ${settings.port}, updated_at = NOW() WHERE id = ${deploymentId}`);
    return confirmed;
  } catch (error) {
    if (changed && before) {
      try {
        await coolify.setApplicationBuildSettings(deployment.coolify_app_uuid, { ...before, buildPackChanged }, application.fqdn);
        const now = await coolify.listEnvs(deployment.coolify_app_uuid);
        for (const key of ["NIXPACKS_NODE_VERSION", "RAILPACK_NODE_VERSION", "DEPLOYVERA_PHP_VERSION", "NIXPACKS_PHP_VERSION", "NIXPACKS_PYTHON_VERSION", "RAILPACK_PYTHON_VERSION"]) {
          const previous = envs.find(env => !env.is_preview && env.key === key);
          if (previous) await coolify.setEnv(deployment.coolify_app_uuid, key, previous.value);
          else for (const env of now.filter(env => !env.is_preview && env.key === key)) await coolify.deleteEnv(deployment.coolify_app_uuid, env.uuid);
        }
      } catch (rollbackError) { console.error(`[deploy] derleme ayarları geri alınamadı: ${rollbackError.message}`); }
    }
    throw error;
  } finally {
    if (restoreAuto) await coolify.setApplicationAutoDeploy(deployment.coolify_app_uuid, true).catch(error => console.warn(`[deploy] auto-deploy geri açılamadı: ${error.message}`));
    if (slot) await releaseBuildSlot(userId, deploymentId);
    await releaseServiceMutationLocks(lock.serviceIds, lock.token);
  }
}

/** Stop the old public container before recording privacy or queuing its replacement.
 * A failed provider update leaves it stopped, and never claims a public app is private.
 */
export async function setDeploymentExposure(userId, deploymentId, exposure) {
  if (!["PUBLIC", "PRIVATE"].includes(exposure)) throw new DeployError("EXPOSURE_INVALID", "Erişim modu geçersiz");
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  if (String(deployment.coolify_resource_kind || "APPLICATION") !== "APPLICATION" || !deployment.coolify_app_uuid) {
    throw new DeployError("EXPOSURE_UNSUPPORTED", "Bu kaynak türünde erişim modu değiştirilemiyor");
  }
  assertServiceOperable(deployment);
  const lock = await acquireServiceMutationLocks([deployment.service_id]);
  let slot = false;
  let restoreNativeAutoDeploy = false;
  try {
    await acquireBuildSlot(userId, deployment.id); slot = true;
    const current = await findDeployment(userId, deploymentId);
    const migration = await findSourceMigration(userId, deploymentId);
    if (["BUILDING", "STARTING"].includes(current.status) || (migration && sourceMigrationOpenStates.includes(migration.status))) {
      throw new DeployError("BUILD_IN_PROGRESS", "Derleme veya kaynak taşıma bitince erişim modunu değiştirin");
    }
    if (current.exposure === exposure) return current;
    if (isEngine(current)) {
      const urls = current.custom_domain
        ? customDomainUrls(current.custom_domain, current.domain, { includeWww: rowIncludeWww(current) }) : [current.domain];
      if (!(await runtime.applyExposure(current, urls, exposure))) {
        throw new DeployError("EXPOSURE_UNSUPPORTED", "Projenin trafiği henüz yeni altyapıya taşınmadı; erişim taşıma bitince kapatılabilir");
      }
      await withUser(userId, tx => tx`UPDATE deployments SET exposure = ${exposure}, updated_at = NOW() WHERE id = ${deploymentId}`);
      return findDeployment(userId, deploymentId);
    }
    const application = await coolify.getApplication(current.coolify_app_uuid);
    if (application.build_pack === "dockercompose" || application.settings?.is_container_label_readonly_enabled === false) {
      throw new DeployError("EXPOSURE_UNSUPPORTED", "Özel proxy/Compose yapılandırmalı kaynakta erişim modu değiştirilemiyor");
    }
    // Existing previews are independent containers with independent public routes.
    if (application.settings?.is_preview_deployments_enabled) throw new DeployError("EXPOSURE_PREVIEWS_EXIST", "Önizleme etkin kaynakta destek ile görüşün");
    // Stop native repository pushes from racing the access-mode replacement.
    if (application.settings?.is_auto_deploy_enabled === true) {
      await coolify.setApplicationAutoDeploy(current.coolify_app_uuid, false);
      restoreNativeAutoDeploy = true;
    }
    const builds = await coolify.listApplicationDeployments(current.coolify_app_uuid);
    const entries = Array.isArray(builds) ? builds : builds?.deployments || [];
    if (entries.some(build => Number(build.pull_request_id) > 0)) throw new DeployError("EXPOSURE_PREVIEWS_EXIST", "Önizleme içeren kaynakta destek ile görüşün");
    if (entries.some(build => ["queued", "in_progress"].includes(String(build.status).toLowerCase()))) {
      throw new DeployError("BUILD_IN_PROGRESS", "Derleme bitince erişim modunu değiştirin");
    }
    const wasRunning = coolify.applicationIsRunning(application);
    if (wasRunning || String(application.status).startsWith("running") || String(application.status).startsWith("starting")) {
      await coolify.stopApplication(current.coolify_app_uuid);
      const deadline = Date.now() + 45_000;
      while (true) {
        const stopped = await coolify.getApplication(current.coolify_app_uuid);
        if (["exited", "stopped"].includes(String(stopped.status).split(":")[0])) break;
        if (Date.now() >= deadline) throw new DeployError("EXPOSURE_STOP_PENDING", "Uygulama henüz durmadı; erişim modu değişmedi. Biraz sonra tekrar deneyin");
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      await setStatus(userId, deploymentId, "STOPPED");
    }
    const domains = current.custom_domain
      ? customDomainUrls(current.custom_domain, current.domain, { includeWww: rowIncludeWww(current) })
      : [current.domain];
    await coolify.setApplicationAccess(current.coolify_app_uuid, domains, exposure);
    const updated = await coolify.getApplication(current.coolify_app_uuid);
    if (exposure === "PRIVATE" && (updated.fqdn || updated.ports_mappings || updated.settings?.is_preview_deployments_enabled)) {
      throw new DeployError("EXPOSURE_NOT_APPLIED", "Sağlayıcı dış erişimi kapatamadı; uygulama durduruldu");
    }
    if (exposure === "PUBLIC" && !domains.filter(Boolean).every(domain =>
      coolify.applicationMetadata(updated).domains?.includes(String(domain).replace(/\/+$/, "")))) {
      throw new DeployError("EXPOSURE_NOT_APPLIED", "Sağlayıcı yayın adresini uygulayamadı; erişim modu değişmedi");
    }
    await withUser(userId, tx => tx`UPDATE deployments SET exposure = ${exposure}, updated_at = NOW() WHERE id = ${deploymentId}`);
    if (wasRunning) {
      await coolify.startApplication(current.coolify_app_uuid);
      await setStatus(userId, deploymentId, "QUEUED");
    }
    return findDeployment(userId, deploymentId);
  } finally {
    if (restoreNativeAutoDeploy) {
      await coolify.setApplicationAutoDeploy(deployment.coolify_app_uuid, true)
        .catch(error => console.warn(`[deploy] native auto-deploy geri açılamadı: ${error.message}`));
    }
    if (slot) await releaseBuildSlot(userId, deploymentId);
    await releaseServiceMutationLocks(lock.serviceIds, lock.token);
  }
}

/** Alan adı sahipliği için 30 dakika yaşayan benzersiz DNS TXT challenge üretir. */
export async function prepareCustomDomainVerification(userId, deploymentId, input, { includeWww: requestedWww, resolver, reuseChallenge = false, existingChallengeOnly = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertCustomDomainEligible(deployment);

  let canonical;
  try {
    canonical = normalizeCustomDomain(input);
  } catch (error) {
    if (error instanceof CustomDomainError) throw new DeployError(error.code, error.message);
    throw error;
  }

  const includeWww = parseIncludeWww(requestedWww) ?? isLikelyApex(canonical);
  let urls;
  try {
    urls = customDomainUrls(canonical, deployment.domain, { includeWww });
  } catch (error) {
    if (error instanceof CustomDomainError) throw new DeployError(error.code, error.message);
    throw error;
  }
  const hostnames = urls.slice(1).map((url) => new URL(url).hostname);
  const dnsTarget = new URL(deployment.domain).hostname.toLowerCase();

  if (deployment.custom_domain === canonical) {
    return { alreadyVerified: true, domain: canonical, includeWww: rowIncludeWww(deployment), hostnames, dnsTarget, records: [] };
  }

  // Aynı hesabın doğrulanmış alan adı altındaki adlarda sahiplik zaten kanıtlı:
  // TXT istenmez, yalnız yönlendirme kayıtları döner (Part C).
  if (await findInheritedAccountDomain(userId, canonical)) {
    return {
      alreadyVerified: false,
      ownershipInherited: true,
      domain: canonical,
      includeWww,
      hostnames,
      recordName: null,
      recordType: null,
      recordValue: null,
      expiresInSeconds: 0,
      dnsTarget,
      records: await buildCustomDomainRecords({
        domain: canonical, includeWww, token: null, managedDomain: deployment.domain, ...(resolver ? { resolver } : {}),
      }),
    };
  }

  // reuseChallenge (DNS otomatik kurulumu, Part D): aynı ad/www için bekleyen challenge varsa
  // aynı TXT değeri yazılır; yoksa ya da farklıysa yeni token üretilir.
  let token = null;
  if (existingChallengeOnly) {
    // Salt okunur kontrol (POST /dns/check): challenge üretilmez/yenilenmez/TTL uzatılmaz.
    let current = null;
    try { current = JSON.parse(await redisClient.get(customDomainChallengeKey(userId, deploymentId))); } catch { current = null; }
    if (!current || current.domain !== canonical || current.includeWww !== includeWww || typeof current.token !== "string") {
      throw new DeployError("DNS_CHECK_NO_CHALLENGE", "Bu alan adı için bekleyen doğrulama yok");
    }
    return {
      alreadyVerified: false, domain: canonical, includeWww, hostnames, dnsTarget,
      recordName: `_deployvera.${canonical}`, recordType: "TXT", recordValue: current.token,
      records: await buildCustomDomainRecords({
        domain: canonical, includeWww, token: current.token, managedDomain: deployment.domain, ...(resolver ? { resolver } : {}),
      }),
    };
  }
  if (reuseChallenge) {
    try {
      const current = JSON.parse(await redisClient.get(customDomainChallengeKey(userId, deploymentId)));
      if (current?.domain === canonical && current.includeWww === includeWww && typeof current.token === "string") token = current.token;
    } catch { token = null; }
  }
  token ??= `deployvera-verification=${crypto.randomBytes(24).toString("base64url")}`;
  await redisClient.set(
    customDomainChallengeKey(userId, deploymentId),
    JSON.stringify({ domain: canonical, token, includeWww }),
    { EX: CUSTOM_DOMAIN_CHALLENGE_TTL_SECONDS },
  );
  const records = await buildCustomDomainRecords({
    domain: canonical, includeWww, token, managedDomain: deployment.domain, ...(resolver ? { resolver } : {}),
  });
  return {
    alreadyVerified: false,
    domain: canonical,
    includeWww,
    hostnames,
    recordName: `_deployvera.${canonical}`,
    recordType: "TXT",
    recordValue: token,
    expiresInSeconds: CUSTOM_DOMAIN_CHALLENGE_TTL_SECONDS,
    dnsTarget,
    records,
  };
}

/** DNS sahipliğini doğrular, çıplak alan adı + www kaydını birlikte etkinleştirir. */
// `ownershipProven` yalnızca sunucu içi çağrılar içindir (kayıt aracısından
// alınan alan adları); HTTP gövdesinden asla okunmaz. TXT kontrolünü atlar,
// yönlendirme DNS'i yine doğrulanır.
// `dryRun` (ajan onayı öncesi ön kontrol): sahiplik TXT'si ve yönlendirme DNS'i doğrulanır, hiçbir şey yazılmaz.
// -> { dryRun: true, alreadyAttached, deployment }.
export async function setCustomDomain(userId, deploymentId, input, { includeWww: requestedWww, ownershipProven = false, resolver, dryRun = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertCustomDomainEligible(deployment);
  const requested = parseIncludeWww(requestedWww);

  let canonical;
  let nextDomains;
  let includeWww;
  try {
    canonical = normalizeCustomDomain(input);
    if (deployment.custom_domain === canonical) return dryRun ? { dryRun: true, alreadyAttached: true, deployment } : deployment;
    const rawChallenge = await redisClient.get(customDomainChallengeKey(userId, deploymentId));
    let challenge = null;
    try {
      challenge = rawChallenge ? JSON.parse(rawChallenge) : null;
    } catch {
      challenge = null;
    }
    const challengeValid = challenge?.domain === canonical && typeof challenge?.token === "string";
    // Hesap alan adından miras: yalnız AYNI kullanıcının doğrulanmış satırı (Part C).
    const ownershipSettled = ownershipProven === true || Boolean(await findInheritedAccountDomain(userId, canonical));
    if (!challengeValid && !ownershipSettled) {
      throw new CustomDomainError(
        "CUSTOM_DOMAIN_OWNERSHIP_REQUIRED",
        "Alan adı sahiplik doğrulaması başlatılmalı",
      );
    }
    const challengeWww = challengeValid && typeof challenge.includeWww === "boolean" ? challenge.includeWww : undefined;
    if (challengeWww !== undefined && requested !== undefined && requested !== challengeWww) {
      throw new CustomDomainError(
        "CUSTOM_DOMAIN_INVALID",
        "includeWww değeri doğrulama başlatılırken seçilenle aynı olmalı",
      );
    }
    includeWww = challengeWww ?? requested ?? isLikelyApex(canonical);
    if (!ownershipSettled) {
      await verifyCustomDomainOwnership(canonical, challenge.token, ...(resolver ? [resolver] : []));
    }
    nextDomains = customDomainUrls(canonical, deployment.domain, { includeWww });
    await verifyCustomDomainDns(canonical, deployment.domain, resolver, { includeWww });
  } catch (error) {
    if (error instanceof CustomDomainError) throw new DeployError(error.code, error.message);
    throw error;
  }
  if (dryRun) return { dryRun: true, alreadyAttached: false, deployment };

  const previous = deployment.custom_domain || null;
  const previousWww = rowIncludeWww(deployment);
  const previousDomains = previous
    ? customDomainUrls(previous, deployment.domain, { includeWww: previousWww })
    : [String(deployment.domain).replace(/\/+$/, "")];

  try {
    await withUser(userId, (tx) => tx`
      UPDATE deployments SET custom_domain = ${canonical}, custom_domain_www = ${includeWww}, updated_at = NOW()
      WHERE id = ${deploymentId}
    `);
  } catch (error) {
    if (error?.code === "23505") {
      throw new DeployError("CUSTOM_DOMAIN_IN_USE", "Bu alan adı başka bir dağıtımda kullanılıyor");
    }
    throw error;
  }

  try {
    await runtime.applyDomains(deployment, nextDomains);
    if (domainRestartAction(deployment.status) === "restart" && !isEngine(deployment)) await coolify.restartApplication(deployment.coolify_app_uuid);
    await redisClient.del(customDomainChallengeKey(userId, deploymentId));
  } catch (error) {
    await withUser(userId, (tx) => tx`
      UPDATE deployments SET custom_domain = ${previous}, custom_domain_www = ${previousWww}, updated_at = NOW()
      WHERE id = ${deploymentId} AND custom_domain = ${canonical}
    `).catch(() => {});
    await runtime.applyDomains(deployment, previousDomains).catch(() => {});
    throw error;
  }
  await deferDomainRestartIfBuilding(userId, deployment);
  return findDeployment(userId, deploymentId);
}

/**
 * Derleme sürerken alan adı değiştiyse yönlendirme etiketleri eski adresle yazılmış olabilir:
 * bayrak kalkar, dağıtım canlıya çıkınca setStatus bir kez yeniden başlatır.
 * Bayrak yazılamazsa alan adı değişikliği geri alınmaz; yalnız günlüğe düşer.
 */
async function deferDomainRestartIfBuilding(userId, deployment) {
  if (isEngine(deployment)) return; // motorda alan adı yeniden başlatma gerektirmez (rota ön proxy'de)
  if (domainRestartAction(deployment.status) !== "defer") return;
  await withUser(userId, (tx) => tx`
    UPDATE deployments SET domain_restart_pending = TRUE WHERE id = ${deployment.id}
  `).catch((error) => {
    console.warn(`[deploy] alan adı yeniden başlatma bayrağı yazılamadı (${deployment.id}): ${error.message}`);
  });
}

/** Derleme sürerken değişen alan adı canlıya çıkınca bir kez uygulanır; başarısızsa bayrak geri konur. */
async function runPendingDomainRestart(userId, deploymentId, appUuid) {
  try {
    await coolify.restartApplication(appUuid);
  } catch (error) {
    console.warn(`[deploy] bekleyen alan adı yeniden başlatması başarısız (${deploymentId}): ${error.message}`);
    await withUser(userId, (tx) => tx`
      UPDATE deployments SET domain_restart_pending = TRUE WHERE id = ${deploymentId}
    `).catch(() => {});
  }
}

/** Özel alan adlarını kaldırır; otomatik DeployVera adresi çalışmaya devam eder. */
export async function removeCustomDomain(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  // Askıdaki/deneme durumundaki bir hizmet de alan adını serbest
  // bırakabilmeli; kaldırma kaynağı ayağa kaldıran bir işlem değildir.
  assertCustomDomainTarget(deployment);
  if (!deployment.custom_domain) return deployment;

  const previous = deployment.custom_domain;
  const managedDomains = [String(deployment.domain).replace(/\/+$/, "")];
  try {
    await runtime.applyDomains(deployment, managedDomains);
    if (domainRestartAction(deployment.status) === "restart" && !isEngine(deployment)) await coolify.restartApplication(deployment.coolify_app_uuid);
    await withUser(userId, (tx) => tx`
      UPDATE deployments SET custom_domain = NULL, custom_domain_www = true, updated_at = NOW()
      WHERE id = ${deploymentId}
    `);
  } catch (error) {
    await runtime.applyDomains(
      deployment,
      customDomainUrls(previous, deployment.domain, { includeWww: rowIncludeWww(deployment) }),
    ).catch(() => {});
    throw error;
  }
  await deferDomainRestartIfBuilding(userId, deployment);
  return findDeployment(userId, deploymentId);
}

const managedHostname = (domain) => {
  try { return new URL(domain).hostname.toLowerCase(); } catch { return null; }
};

/** Kullanıcının bağlı alan adları ve yeni alan adı bağlanabilecek dağıtımlar. */
export async function listCustomDomainConnections(userId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT d.*, s.plan_id AS plan_id, s.status AS service_status, s.is_trial AS service_is_trial,
           EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()) AS service_payment_overdue,
           s.resource_pool_state AS service_resource_pool_state,
           s.disk_pool_state AS service_disk_pool_state,
           (auth_user_role(${userId}) = 'admin') AS user_is_admin
    FROM deployments d JOIN services s ON s.id = d.service_id
    WHERE d.user_id = ${userId}
    ORDER BY d.created_at DESC
  `);
  const accountDomains = (await listVerifiedAccountDomains(userId))
    .map(({ id, domain, autoAssign, baseLabel }) => ({ id, domain, autoAssign, baseLabel }));
  const connections = [];
  const candidates = [];
  for (const row of rows) {
    const dnsTarget = row.domain ? managedHostname(row.domain) : null;
    if (row.custom_domain) {
      const includeWww = rowIncludeWww(row);
      connections.push({
        deploymentId: row.id,
        deploymentName: row.name,
        serviceId: row.service_id,
        hostname: row.custom_domain,
        includeWww,
        hostnames: includeWww ? [row.custom_domain, `www.${row.custom_domain}`] : [row.custom_domain],
        dnsTarget,
        deploymentStatus: row.status,
        registrationId: null,
      });
    }
    const reason = customDomainIneligibility(row);
    candidates.push({
      deploymentId: row.id,
      deploymentName: row.name,
      serviceId: row.service_id,
      dnsTarget,
      eligible: reason === null,
      reason,
      customDomain: row.custom_domain || null,
      suggestedLabel: defaultSubdomainLabel(deploymentLabelSource(row)),
    });
  }
  return { connections, candidates, accountDomains };
}

/** Bağlı alan adının her adının şu an yönetilen adrese yönlenip yönlenmediğini canlı DNS ile sorar. */
export async function checkCustomDomainConnection(userId, deploymentId, { resolver } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (!deployment.custom_domain || !deployment.domain) {
    throw new DeployError("CUSTOM_DOMAIN_NOT_CONNECTED", "Bu dağıtıma bağlı özel alan adı yok");
  }
  let result;
  try {
    result = await checkCustomDomainRouting(
      deployment.custom_domain, deployment.domain, resolver, { includeWww: rowIncludeWww(deployment) },
    );
  } catch (error) {
    if (error instanceof CustomDomainError) throw new DeployError(error.code, error.message);
    throw error;
  }
  return {
    hostname: deployment.custom_domain,
    checks: result.checks,
    checkedAt: new Date().toISOString(),
  };
}

const ACTIONS = {
  start: coolify.startResource,
  stop: coolify.stopResource,
  restart: coolify.restartResource,
};

// `stop` her zaman izinli: askıdaki/deneme süresi dolan bir hizmette bile
// kullanıcı kaynağı kapatabilmeli. Yalnızca yeniden AYAĞA KALDIRAN
// eylemler ödeme durumuna bakıyor.
const GATED_ACTIONS = new Set(["start", "restart"]);

async function managedLifecycleResources(userId, deploymentId) {
  return withUser(userId, (tx) => tx`
    SELECT label, role, coolify_resource_kind, coolify_resource_uuid
    FROM deployment_managed_resources
    WHERE deployment_id = ${deploymentId}
    ORDER BY role, created_at
  `);
}

async function runLifecycleAction(deployment, dependencies, action) {
  if (isEngine(deployment)) {
    // Motor satırı: bağımlılık yok (hazırlık denetimi engeller), tek çağrı; restart motorda yeni sürüm olarak (derlemesiz) yürür.
    try { await runtime.control(deployment, action); } catch (error) {
      console.warn(`[runtime] ${action} başarısız (${deployment.id}): ${error?.code || error?.name}`);
      throw new DeployError("RESOURCE_CONTROL_FAILED", "Uygulama kaynağı yönetilemedi; lütfen tekrar deneyin");
    }
    return;
  }
  if (action === "restart") {
    // Bir Compose restart'ının güvenli karşılığı: önce yazan uygulamayı,
    // sonra veri kaynaklarını kapat; ters sırada yeniden aç.
    await runLifecycleAction(deployment, dependencies, "stop");
    try {
      return await runLifecycleAction(deployment, dependencies, "start");
    } catch (error) {
      // Restart'ın stop yarısı tamamlandı; start yarısı patlarsa panel LIVE
      // gösteremez. Bağımlılıklar kısmen açılsa bile ana uygulama kapalıdır.
      error.primaryStopped = true;
      throw error;
    }
  }

  const run = ACTIONS[action];
  for (const target of lifecycleTargets(deployment, dependencies, action)) {
    try {
      await run(target.coolify_resource_kind, target.coolify_resource_uuid);
    } catch (error) {
      const dependency = target.coolify_resource_uuid !== deployment.coolify_app_uuid;
      const wrapped = new DeployError(
        dependency ? "DEPENDENCY_CONTROL_FAILED" : "RESOURCE_CONTROL_FAILED",
        dependency
          ? `Uygulama işlemi tamamlandı ancak bağlı ${target.label} kaynağı yönetilemedi; lütfen tekrar deneyin`
          : "Uygulama kaynağı yönetilemedi; lütfen tekrar deneyin",
      );
      // Stop sırasında buraya bir bağımlılıkta geldiysek ana uygulama zaten
      // kapanmıştır. Panelin onu hâlâ LIVE göstermesine izin verme.
      wrapped.primaryStopped = action === "stop" && dependency;
      throw wrapped;
    }
  }
}

/** Müşteri/yönetici elle durdurdu: push'lar beklesin, sağlık uyarısı gitmesin (db/242). */
const markUserStopped = (userId, deploymentId) => withUser(userId, (tx) => tx`
  UPDATE deployments SET stopped_by_user_at = COALESCE(stopped_by_user_at, NOW()) WHERE id = ${deploymentId}
`);

export async function control(userId, deploymentId, action, { byUser = false } = {}) {
  if (!ACTIONS[action]) throw new DeployError("UNKNOWN_ACTION", "Bilinmeyen işlem");

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (GATED_ACTIONS.has(action)) {
    assertServiceOperable(deployment);
    // Coolify'da start/restart git'ten tam bir yeniden derleme kuyruğa alır (bkz. aşağıdaki not):
    // deploy() gibi, ÖZEL kaynak erişimi herhangi bir Coolify çağrısından ÖNCE yeniden doğrulanır.
    if (deployment.coolify_resource_kind !== "SERVICE") {
      await assertDeploymentSourceAccess(userId, deployment, { repairLegacy: true });
    }
  }

  if (action !== "stop") await acquireBuildSlot(userId, deploymentId);
  try {
    const dependencies = await managedLifecycleResources(userId, deploymentId);
    // Durdurma/yeniden başlatma konteyneri hemen yok eder: son satırlar önce arşive (sınırlı bekleme).
    if (action === "stop" || action === "restart") {
      await captureRuntimeSnapshot(deployment, `pre-${action}`, { waitMs: STOP_SNAPSHOT_WAIT });
    }
    await runLifecycleAction(deployment, dependencies, action);
    // COOLIFY'a dönmüş satırın motorda kalan iş yükü de dursun; erişilemezse askı taraması yeniden dener.
    if (action === "stop" && deployment.engine_workload_id && !isEngine(deployment)) {
      await runtime.stopWorkload(deployment).catch((error) => console.warn(`[runtime] iş yükü durdurulamadı (${deploymentId}): ${error?.code || error?.name}`));
    }
    await recordEvent(
      userId,
      deploymentId,
      action.toUpperCase(),
      action === "stop" ? "FINISHED" : "QUEUED",
    );
    if (action === "stop" && byUser) await markUserStopped(userId, deploymentId);
  } catch (error) {
    if (error.primaryStopped) {
      if (byUser && action === "stop") await markUserStopped(userId, deploymentId).catch(() => {});
      await setStatus(userId, deploymentId, "STOPPED").catch(() => {});
      await recordEvent(
        userId,
        deploymentId,
        action.toUpperCase(),
        "FAILED",
        "Ana uygulama durdu; bağlı kaynaklardan en az biri yönetilemedi.",
      ).catch(() => {});
    }
    if (action !== "stop") await releaseBuildSlot(userId, deploymentId);
    throw error;
  }
  if (action === "stop") await releaseBuildSlot(userId, deploymentId);

  // Coolify'da start/restart bir dağıtım kuyruğa alıyor, konteyneri anında
  // ayağa kaldırmıyor. Durumu QUEUED yapıyoruz ki panel yoklamayı sürdürsün
  // ve gerçek ilerleme syncStatus üzerinden gelsin.
  return setStatus(userId, deploymentId, action === "stop" ? "STOPPED" : "QUEUED");
}

/**
 * Bir hizmetin çalışan tüm dağıtımlarını en iyi çaba ile durdurur.
 *
 * Hizmet askıya alındığında (yönetici elle ya da ödeme gecikmesi yüzünden
 * cron) müşteri konteynerleri kullanmaya devam edemesin diye çağrılıyor.
 * Coolify'a ulaşılamayan bir dağıtım diğerlerini engellemesin diye
 * `allSettled` kullanılıyor — durum değişikliği veritabanında kalıcı
 * olmalı, dış servisin o an ayakta olmasına bağlı olmamalı.
 */
export async function stopAllForService(userId, serviceId) {
  const rows = await withUser(userId, (tx) => tx`
    SELECT id, status FROM deployments WHERE service_id = ${serviceId} AND NOT adopted
  `);
  const targets = rows.filter((d) => !["STOPPED", "FAILED"].includes(d.status));

  const results = await Promise.allSettled(
    targets.map((d) => control(userId, d.id, "stop")),
  );
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      console.warn(`[deploy] durdurulamadı (${targets[index].id}): ${result.reason?.message}`);
    }
  });
  return results;
}

/**
 * Askıya alınan/engellenen hesapla ilişkili TÜM çalışan dağıtımları durdurur: hesabın kendi projeleri (başka
 * birinin paylaşılan hizmetinde olsa da) ve hesabın sahibi olduğu hizmetlerdeki collaborator projeleri.
 * Bulma RLS'ten bağımsız yönetici fonksiyonuyla yapılır; durdurma dağıtımın kendi sahibi adına çalışır.
 * Yalnız o hesaba bağlı dağıtımlara dokunur; zaten durmuş olanlar dönmediği için tekrar çağrılabilir.
 * Denetim: suspension/collaborator-projects-not-stopped.
 */
export async function stopAllForAccount(accountId) {
  const listed = await sql`SELECT id, user_id FROM admin_list_account_deployments(${accountId}::uuid)`;
  // Yönetici bağladığı ortak servisler (adopted) hesap askıya alınınca/süresi dolunca durdurulmaz.
  const rows = [];
  for (const row of listed) {
    const found = await findDeployment(row.user_id, row.id).catch(() => null);
    if (!found?.adopted) rows.push(row);
  }
  const results = await Promise.allSettled(rows.map((d) => control(d.user_id, d.id, "stop")));
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      console.warn(`[deploy] durdurulamadı (${rows[index].id}): ${result.reason?.message}`);
    }
  });
  return results;
}

/** Askıdaki hizmetin ya da güvenlik karantinasındaki dağıtımın çalışmasına izin verilmez. */
const mustNotRun = (deployment) => deployment.service_status === "SUSPENDED"
  || /^(?:OPEN_PROXY_TUNNEL|REMOTE_AGENT_COMMAND_EXECUTION|CRYPTO_MINING_WORKLOAD|NETWORK_ATTACK_TOOL|OBFUSCATED_MALICIOUS_PAYLOAD|DEPLOYMENT_POLICY_BLOCKED):/.test(String(deployment.last_error || ""));

/**
 * Coolify'daki gerçek durumu okuyup bizim kaydı günceller.
 *
 * Yalnızca uygulama durumuna bakmak yetmiyor ve bu bir tuzak: Coolify'da
 * "start" çağrısı konteyneri başlatmakla kalmıyor, tam bir dağıtım kuyruğa
 * alıyor ("Deployment request queued"). O dağıtım sürerken uygulama hâlâ
 * `exited` görünüyor. Sadece ona bakan bir eşleme, işlem daha başlamadan
 * "durduruldu" der; panel de geçiş hali kalmadı sanıp yoklamayı bırakır ve
 * konteyner ayağa kalksa bile ekran güncellenmez.
 *
 * Bu yüzden önce son DAĞITIM kaydına bakıyoruz (sırada/sürüyor/bitti),
 * uygulama durumunu ancak dağıtım bittiğinde belirleyici sayıyoruz.
 */
// Panel birden çok sekmeden/kullanıcıdan aynı dağıtımı sık sık eşitliyor; her
// çağrı Coolify'a iki istek demek. Kısa TTL + uçuştaki istekleri birleştirme.
const SYNC_COALESCE_TTL_MS = 4_000;
const coalescedSync = createCommitStatusCache({ max: 1024 });

const withDeadline = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`zaman aşımı (${ms} ms)`)), ms);
  promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});
const driftSeen = new Map();
const driftThrottled = (key, minIntervalMs) => {
  const now = Date.now();
  if (now - (driftSeen.get(key) ?? 0) < minIntervalMs) return true;
  driftSeen.set(key, now);
  if (driftSeen.size > 2000) driftSeen.delete(driftSeen.keys().next().value);
  return false;
};

/**
 * Tek dağıtımın Coolify farkını GET sırasında kapatır (Coolify kazanır). Kısa zaman aşımı ve hata
 * durumunda DB satırı aynen döner: sayfa asla bozulmaz. Dağıtım başına en çok `minIntervalMs`'de bir Coolify okuması.
 */
export async function reconcileDeploymentDrift(userId, deployment, { timeoutMs = 2000, minIntervalMs = 30_000 } = {}) {
  if (!deployment?.coolify_app_uuid || (deployment.coolify_resource_kind || "APPLICATION") !== "APPLICATION" || isEngine(deployment)
      || !coolify.isConfigured() || driftThrottled(`d:${deployment.id}`, minIntervalMs)) return deployment;
  try {
    const application = await withDeadline(coolify.getApplication(deployment.coolify_app_uuid), timeoutMs);
    if (!application || typeof application !== "object") return deployment;
    const changed = await syncApplicationMetadata(userId, deployment, application);
    return changed ? ((await findDeployment(userId, deployment.id)) ?? deployment) : deployment;
  } catch (error) {
    console.warn(`[drift] ${deployment.id} Coolify ile karşılaştırılamadı, kayıtlı değerler gösteriliyor: ${error.message}`);
    return deployment;
  }
}

/**
 * Internal yönetici "dış ağa açık uygulamalar" listesi için: Coolify'daki tek `/applications` listesiyle
 * (önbellekli, tek istek) dış adresi olan uygulamaları ve listedeki satırları karşılaştırır. Kayıt dışı
 * (Coolify'da açılmış) uygulamalar için yalnız fark varsa sahipler taranır. Hata/zaman aşımında sessizce vazgeçer.
 * @returns {Promise<number>} düzeltilen satır sayısı
 */
export async function reconcileInternalPublicExposure({ timeoutMs = 3000, minIntervalMs = 20_000 } = {}) {
  if (!internalMode() || !coolify.isConfigured() || driftThrottled("internal-public", minIntervalMs)) return 0;
  try {
    const applications = await withDeadline(coolify.listApplications(), timeoutMs);
    const byUuid = new Map(applications.filter((app) => app?.uuid).map((app) => [app.uuid, app]));
    const publicUuids = new Set([...byUuid].filter(([, app]) => deriveFqdnState(app, { internal: true }).publicDomain).map(([uuid]) => uuid));
    const listed = await sql`SELECT id, owner_id FROM admin_list_public_apps()`;
    const knownIds = new Set(listed.map((row) => row.id));
    const knownUuids = new Set();
    let changed = 0;
    const fix = async (userId, deployment) => {
      const app = byUuid.get(deployment.coolify_app_uuid);
      if (!app || isEngine(deployment) || (deployment.coolify_resource_kind || "APPLICATION") !== "APPLICATION") return;
      const state = deriveFqdnState(app, { internal: true, exposure: deployment.exposure });
      if (await applyPublicDomainChange(userId, deployment, publicDomainChange(deployment, state.publicDomain))) changed += 1;
    };
    for (const row of listed) {
      const deployment = await findDeployment(row.owner_id, row.id);
      if (!deployment) continue;
      knownUuids.add(deployment.coolify_app_uuid);
      await fix(row.owner_id, deployment);
    }
    // Listede olmayan ama Coolify'da dış adresi bulunan uygulama var mı: yalnız o zaman sahip taraması.
    const unlisted = new Set([...publicUuids].filter((uuid) => !knownUuids.has(uuid)));
    if (unlisted.size) {
      for (const { user_id: ownerId } of await sql`SELECT user_id FROM monitored_deployment_owners()`) {
        for (const deployment of await listDeployments(ownerId)) {
          if (unlisted.has(deployment.coolify_app_uuid) && !knownIds.has(deployment.id)) await fix(ownerId, deployment);
        }
      }
    }
    return changed;
  } catch (error) {
    console.warn(`[drift] dış ağ listesi Coolify ile karşılaştırılamadı: ${error.message}`);
    return 0;
  }
}

/**
 * `syncStatus`'un kısa süre birleştirilen hâli. Önbelleğe ANCAK sahiplik
 * (RLS'li findDeployment) doğrulandıktan sonra girilir; anahtar kullanıcı +
 * dağıtım olduğu için başka hesabın sonucu asla paylaşılmaz.
 */
export async function coalescedStatusSync(userId, deploymentId, { cache = coalescedSync } = {}) {
  const owned = await findDeployment(userId, deploymentId);
  if (!owned) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  return cache(`${userId}:${deploymentId}`, () => syncStatus(userId, deploymentId), SYNC_COALESCE_TTL_MS);
}

async function syncResourceMove(userId, initial) {
  const lock = await acquireServiceMutationLocks(
    [initial.service_id, initial.resource_move_source_service_id], initial.id,
  ).catch(error => { if (error.code !== "SERVICE_BUSY") throw error; return null; });
  if (!lock) return initial;
  try {
    const current = await findDeployment(userId, initial.id);
    if (!current.resource_move_source_service_id) return null;
    if (!current.resource_move_job_uuid) {
      const history = await coolify.listApplicationDeployments(current.coolify_app_uuid);
      const since = new Date(current.resource_move_expires_at).getTime() - 20 * 60_000;
      const accepted = (Array.isArray(history) ? history : history?.deployments || [])
        .find(build => new Date(build.created_at || build.started_at).getTime() >= since);
      if (accepted?.deployment_uuid) {
        await withUser(userId, tx => tx`UPDATE deployments SET resource_move_job_uuid=${accepted.deployment_uuid}
          WHERE id=${current.id}`);
        return current;
      }
    }
    const job = current.resource_move_job_uuid
      ? await coolify.getDeployment(current.resource_move_job_uuid) : null;
    const app = await coolify.getApplication(current.coolify_app_uuid);
    const terminal = ["finished", "failed", "error", "cancelled", "cancelled-by-user"].includes(job?.status);
    const stopped = current.status === "STOPPED" && /^(exited|stopped)(:|$)/.test(String(app?.status || "")) && terminal;
    const dependenciesVerified = await linkedResourceMovesVerified(
      coolify, current.resource_move_dependencies || [], current.resource_move_rolling_back === true,
    );
    if (dependenciesVerified && (stopped || (job?.status === "finished" && coolify.applicationIsRunning(app) &&
        (!current.resource_move_requires_host_proof || current.resource_move_verified_at)))) {
      await withUser(userId, tx => tx`UPDATE deployments SET
        resource_move_source_service_id=NULL, resource_move_source_environment_uuid=NULL,
        resource_move_expires_at=NULL, resource_move_verified_at=NULL,
        resource_move_job_uuid=NULL, resource_move_rolling_back=FALSE,
        resource_move_dependencies='[]'::jsonb, updated_at=NOW()
        WHERE id=${current.id}`);
      scheduleServiceResourceReconciliation(userId, current.resource_move_source_service_id);
      scheduleServiceResourceReconciliation(userId, current.service_id);
      await releaseBuildSlot(userId, current.id);
      return stopped ? current : null;
    }
    if (current.status === "STOPPED") {
      if (job && !terminal) await coolify.cancelDeployment(current.resource_move_job_uuid);
      return current;
    }
    const failed = ["failed", "error", "cancelled", "cancelled-by-user"].includes(job?.status);
    const expired = new Date(current.resource_move_expires_at).getTime() <= Date.now() + 60_000;
    if (!failed && !expired) return setStatus(userId, current.id, "STARTING");
    if (current.resource_move_rolling_back) {
      return setStatus(userId, current.id, "FAILED", { lastError: "resource_move_rollback_failed" });
    }
    // Cancellation is asynchronous. Do not rewrite provider settings while a
    // queued/in-progress replacement could still start with the old settings.
    if (job && !["finished", "failed", "error", "cancelled", "cancelled-by-user"].includes(job.status)) {
      await coolify.cancelDeployment(current.resource_move_job_uuid);
      return setStatus(userId, current.id, "STARTING");
    }
    if (!job) {
      const builds = await coolify.listApplicationDeployments(current.coolify_app_uuid);
      const active = (Array.isArray(builds) ? builds : builds?.deployments || [])
        .find(build => ["queued", "in_progress", "running"].includes(build.status));
      if (active) {
        await coolify.cancelDeployment(active.deployment_uuid);
        return setStatus(userId, current.id, "STARTING");
      }
    }
    const source = await findService(userId, current.resource_move_source_service_id);
    if (!source || !current.resource_move_source_environment_uuid) {
      return setStatus(userId, current.id, "FAILED", { lastError: "resource_move_rollback_unavailable" });
    }
    await moveLinkedResources(coolify, current.resource_move_dependencies || [], true);
    await coolify.moveApplication(current.coolify_app_uuid, current.resource_move_source_environment_uuid);
    const [{ count }] = await withUser(userId, tx => tx`SELECT count(*)::int AS count FROM deployments WHERE service_id=${source.id} AND NOT adopted`);
    const share = deploymentResourceShare(source, count + 1);
    await coolify.setApplicationResourceLimits(current.coolify_app_uuid, share);
    await withUser(userId, tx => tx`UPDATE deployments SET service_id=${source.id},
      assigned_cpu=${share.cpus}, assigned_memory_mb=${share.memoryMb}, assigned_disk_gb=${share.diskGb},
      resource_move_source_service_id=${current.service_id}, resource_move_expires_at=NOW() + INTERVAL '20 minutes',
      resource_move_verified_at=NULL, resource_move_job_uuid=NULL, resource_move_rolling_back=TRUE,
      resource_move_requires_host_proof=${share.resourcePool},
      status='STARTING', updated_at=NOW() WHERE id=${current.id}`);
    const restart = await coolify.restartApplication(current.coolify_app_uuid);
    await withUser(userId, tx => tx`UPDATE deployments SET resource_move_job_uuid=${restart?.deployment_uuid || null}
      WHERE id=${current.id}`);
    return setStatus(userId, current.id, "STARTING", { lastError: "resource_move_rolled_back" });
  } finally {
    await releaseServiceMutationLocks(lock.serviceIds, lock.token);
  }
}

// Gölge derleme (faz 1 sınırları lib/engine-shadow.js başında). ENGINE_SHADOW_ENABLED=true değilse hiçbir şey yapmaz.
const engineShadow = createShadowTrigger({ getEnvs: coolify.listEnvs });

export async function syncStatus(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.runtime === "ENGINE" && isEngine(deployment)) return syncEngineStatus(userId, deployment);
  if (deployment.resource_move_source_service_id) {
    const pending = await syncResourceMove(userId, deployment);
    if (pending) return pending;
  }

  const updateStatus = (status, extra = {}) => setStatus(userId, deploymentId, status, { ...extra, preserveAttempt: true });
  const isService = deployment.coolify_resource_kind === "SERVICE";
  const [app, builds] = await Promise.all([
    coolify.getResource(deployment.coolify_resource_kind, deployment.coolify_app_uuid),
    isService
      ? Promise.resolve([])
      // Coolify bu uçta her derlemenin tam logunu döndürür (~100 KB, bazen 2 MB). 30 sn'lik
      // izleyici tüm uygulamalar için 10'ar log çekince Coolify php-fpm/DB doyuyordu
      // (docs/ops/COOLIFY_LOAD_2026-11-18.md); durum için son birkaç derleme yeter.
      : coolify.listApplicationDeployments(deployment.coolify_app_uuid, { skip: 0, take: 3 }).catch(() => []),
  ]);

  if (!isService) {
    await syncApplicationMetadata(userId, deployment, app);
  }

  const list = Array.isArray(builds) ? builds : (builds?.deployments ?? []);
  // Liste en yeniden eskiye geliyor.
  const latest = list[0];
  const build = String(latest?.status || "").toLowerCase();
  const evidence = releaseEvidence(list);
  // Bitmiş denemelerin tam logu hukuki arşive (idempotent; beklenmez, hata fırlatmaz).
  if (!isService) void captureTerminalBuilds(deployment, list);
  // Coolify'ın kaynak aktarımı/erişimi (altyapı) hatası motorla karşılaştırılamaz; gölge derleme ateşle-unut, hata fırlatmaz.
  if (!isService) void engineShadow({
    deployment, app, builds: list,
    skip: () => ["failed", "error"].includes(build) && ["source_transfer", "source_access"].includes(buildFailureDiagnosis(latest?.logs).code) ? "source_infra" : null,
  });
  if (!isService && latest) await withUser(userId, tx => tx`
    UPDATE deployments SET latest_build = ${JSON.stringify(evidence.attempt)}::text::jsonb,
      last_deployed_at = COALESCE(${evidence.publishedAt}::timestamptz, last_deployed_at)
    WHERE id = ${deploymentId} AND (latest_build IS DISTINCT FROM ${JSON.stringify(evidence.attempt)}::text::jsonb
      OR (${evidence.publishedAt}::timestamptz IS NOT NULL AND last_deployed_at IS DISTINCT FROM ${evidence.publishedAt}::timestamptz))
  `);

  const confirmRuntimeFailure = (reason) => runtimeFailureConfirmed(
    redisClient, deploymentId, latest, reason,
  ).catch((error) => {
    console.warn(`[deploy] runtime failure confirmation unavailable (${deploymentId}): ${error.message}`);
    return false;
  });

  if (build === "queued") {
    await confirmRuntimeFailure(null);
    return updateStatus("QUEUED");
  }
  if (build === "in_progress" || build === "running") {
    await confirmRuntimeFailure(null);
    return updateStatus("BUILDING");
  }
  // Elle durdurulmuş: eski başarısız derleme ya da exited:unhealthy hata/e-posta üretmez.
  if (deployment.stopped_by_user_at && !coolify.applicationIsRunning(app)) {
    await confirmRuntimeFailure(null);
    return updateStatus("STOPPED");
  }

  if (build === "failed" || build === "error") {
    await releaseBuildSlot(userId, deploymentId);
    const diagnosis = buildFailureDiagnosis(latest?.logs);
    const buildId = String(latest?.deployment_uuid || "");
    if (diagnosis.code === "source_transfer" && COOLIFY_BUILD_ID.test(buildId)) {
      const retryAccepted = await redisClient.set(sourceRetryKey(deploymentId, buildId), "1", {
        NX: true,
        EX: SOURCE_RETRY_TTL_SECONDS,
      }).catch((error) => {
        console.warn(`[deploy] kaynak aktarımı tekrar kilidi alınamadı (${deploymentId}): ${error.message}`);
        return null;
      });
      if (retryAccepted === "OK") {
        try {
          await coolify.triggerDeploy(deployment.coolify_app_uuid, { source: "MANUAL", actorUserId:userId });
          await recordEvent(userId, deploymentId, "SOURCE_RETRY", "QUEUED", buildId);
          return updateStatus("QUEUED", { lastError: null });
        } catch (error) {
          console.warn(`[deploy] kaynak aktarımı otomatik tekrar başlatılamadı (${deploymentId}): ${error.message}`);
        }
      }
    }
    // Platform kaynaklı kaynak erişimi hatası (Gitea proxy 5xx/bağlantı): ~30 sn sonra TEK kez yeniden dene.
    // Kimlik/yetki hataları isPlatformSourceAccessFailure tarafından dışarıda bırakılır.
    if (diagnosis.code === "source_access" && COOLIFY_BUILD_ID.test(buildId) && isPlatformSourceAccessFailure(latest?.logs)) {
      const step = await sourceAccessRetryStep(redisClient, sourcePlatformRetryKey(deploymentId, buildId));
      if (step === "wait") return updateStatus("QUEUED", { lastError: null });
      if (step === "fire") {
        try {
          await coolify.triggerDeploy(deployment.coolify_app_uuid, { source: "MANUAL", actorUserId:userId });
          await recordEvent(userId, deploymentId, "SOURCE_RETRY", "QUEUED", buildId);
          return updateStatus("QUEUED", { lastError: null });
        } catch (error) {
          console.warn(`[deploy] platform kaynak erişimi otomatik tekrar başlatılamadı (${deploymentId}): ${error.message}`);
        }
      }
    }
    return updateStatus("FAILED", {
      lastError: diagnosis.code === "source_transfer" ? "source_transfer" : latest?.status ?? null,
      failureReason: diagnosis,
    });
  }

  // Kullanıcının iptali hata değildir; mevcut konteynerin durumu belirleyicidir.
  if (["cancelled", "cancelled-by-user"].includes(build)) await releaseBuildSlot(userId, deploymentId);

  // Coolify yeni uygulamaları ilk build kaydı oluşmadan exited:unhealthy
  // diye döndürebilir. Tamamlanmış yayın kanıtı olmadan runtime hatası üretme.
  const hasPublishedBuild = list.some((entry) => String(entry.status || "").toLowerCase() === "finished");
  if (!isService && !deployment.last_deployed_at && !hasPublishedBuild) {
    if (["cancelled", "cancelled-by-user"].includes(build)) {
      return updateStatus("STOPPED");
    }
    if (!latest) {
      const falseRuntimeFailure = ["runtime_unhealthy", "runtime_crash_loop", "runtime_restarting"].includes(deployment.last_error);
      if (deployment.status === "STOPPED" || (deployment.status === "FAILED" && !falseRuntimeFailure)) return deployment;
      // Engellenmiş/karantinadaki proje kuyrukta "Sırada" görünmesin (Coolify'da işi yok).
      if (deployment.quarantined_at || CONTAINED_ERROR_RE.test(String(deployment.last_error || ""))) {
        return updateStatus("STOPPED", { lastError: deployment.last_error });
      }
      // Hiç Coolify işi oluşmamış ilk derleme: süre dolunca sonsuza dek QUEUED tutma.
      const createdAt = Date.parse(deployment.created_at);
      if (Number.isFinite(createdAt) && Date.now() - createdAt > FIRST_BUILD_START_GRACE_MS) {
        return updateStatus("FAILED", { lastError: "FIRST_BUILD_NOT_STARTED:" });
      }
      return updateStatus("QUEUED");
    }
    return updateStatus("STARTING");
  }

  // Dağıtım bitti; artık konteynerin kendi durumu belirleyici.
  const raw = String(app?.status || app?.application_status || "").trim().toLowerCase();
  const [runtime, health] = raw.split(":");
  if (runtime === "restarting" || app?.restart_limit_reached === true) {
    await releaseBuildSlot(userId, deploymentId);
    const crashLoop = Number(app?.restart_count || 0) >= 3 || app?.restart_limit_reached === true;
    const confirmed = crashLoop && await confirmRuntimeFailure("runtime_crash_loop");
    if (!crashLoop) await confirmRuntimeFailure(null);
    return updateStatus(confirmed ? "FAILED" : "STARTING", {
      lastError: confirmed ? "runtime_crash_loop" : "runtime_restarting",
    });
  }
  // Coolify durdurulmuş konteyneri "exited:unhealthy" bildirir; çökme döngüsü yoksa bu bir durdurmadır, sağlık hatası değil.
  if (runtime === "exited" || runtime === "stopped") {
    await releaseBuildSlot(userId, deploymentId);
    // Tek bir "exited" okuması (Coolify/konteyner yeniden oluşturma anı) çalışan projeyi STOPPED'a çevirmesin:
    // STOPPED satırları sonraki turlarda izlenmediği için yanlış durum kalıcı olurdu. Bilinçli durdurma
    // (kullanıcı/yönetici, askı, karantina, zaten STOPPED) hemen yazılır; diğerleri ikinci okumayla doğrulanır.
    const intentional = deployment.status === "STOPPED" || deployment.stopped_by_user_at || deployment.quarantined_at
      || deployment.service_status === "SUSPENDED" || CONTAINED_ERROR_RE.test(String(deployment.last_error || ""));
    if (!intentional && !await confirmRuntimeFailure("runtime_exited")) return deployment;
    await confirmRuntimeFailure(null);
    return updateStatus("STOPPED");
  }
  if (runtime === "starting" || (runtime === "running" && health === "starting")) {
    await confirmRuntimeFailure(null);
    return updateStatus("STARTING");
  }
  if (runtime === "unhealthy" || health === "unhealthy") {
    await releaseBuildSlot(userId, deploymentId);
    if (!await confirmRuntimeFailure("runtime_unhealthy")) {
      return updateStatus("STARTING");
    }
    return updateStatus("FAILED", { lastError: "runtime_unhealthy" });
  }
  await confirmRuntimeFailure(null);
  if (coolify.applicationIsRunning(app)) {
    if (mustNotRun(deployment)) {
      await releaseBuildSlot(userId, deploymentId);
      await runtime.stopResource(deployment.coolify_resource_kind, deployment.coolify_app_uuid).catch((error) => {
        console.warn(`[deploy] askıdaki/karantinadaki çalışan kaynak durdurulamadı (${deploymentId}): ${error.message}`);
      });
      return updateStatus("STOPPED", { lastError: deployment.last_error });
    }
    await releaseBuildSlot(userId, deploymentId);
    if (isService || build === "finished") await withUser(userId, (tx) => tx`
      UPDATE deployment_events SET status = 'FINISHED', finished_at = NOW()
      WHERE id = (
        SELECT id FROM deployment_events
        WHERE deployment_id = ${deploymentId} AND status = 'QUEUED'
        ORDER BY created_at DESC LIMIT 1
      )
    `);
    const deployedAt = isService && deployment.status !== "LIVE" ? new Date() : evidence.publishedAt;
    return updateStatus("LIVE", {
      deployedAt, published: isService || build === "finished",
      buildDurationMs: isService ? null : evidence.publishedBuildMs,
    });
  }
  return findDeployment(userId, deploymentId);
}

/** Liste yenilemesi için kullanıcının tüm dağıtımlarını Coolify'dan tazeler. */
const MONITORED = new Set([...TRANSITIONAL, "LIVE", "FAILED"]);
const MAX_PARALLEL_SYNC = 5;
const STATUS_SYNC_LOCK_TTL_SECONDS = 60;
const statusSyncKey = (userId) => `deploy:status-sync:${userId}`;

async function syncRows(userId, rows) {
  for (let start = 0; start < rows.length; start += MAX_PARALLEL_SYNC) {
    await Promise.all(rows.slice(start, start + MAX_PARALLEL_SYNC).map((row) =>
      syncStatus(userId, row.id).catch((error) => {
        console.warn(`[deploy] ${row.id} senkronize edilemedi: ${error.message}`);
      }),
    ));
  }
  return listDeployments(userId);
}

/** `ownOnly`: yalnız user_id'si userId olan satırlar Coolify ile eşitlenir (jeton istekleri). */
export async function syncDeployments(userId, { ownOnly = false } = {}) {
  const token = crypto.randomUUID();
  let acquired;
  try {
    acquired = await redisClient.set(statusSyncKey(userId), token, {
      NX: true,
      EX: STATUS_SYNC_LOCK_TTL_SECONDS,
    });
  } catch (error) {
    console.warn(`[deploy] durum yenileme kilidi alınamadı: ${error.message}`);
  }
  if (acquired !== "OK") return listDeployments(userId);

  try {
    const rows = await listDeployments(userId);
    return await syncRows(userId, ownOnly ? rows.filter((row) => row.user_id === userId) : rows);
  } finally {
    await redisClient.eval(`
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      end
      return 0
    `, {
      keys: [statusSyncKey(userId)],
      arguments: [token],
    }).catch((error) => console.warn(`[deploy] durum yenileme kilidi bırakılamadı: ${error.message}`));
  }
}

/** Derlemeleri ve çalışan/başlangıçta hata veren uygulamaları yoklar. */
const stableMonitorResyncMs = Number(process.env.DEPLOYMENT_MONITOR_STABLE_RESYNC_MS || 10 * 60_000);
const stableSyncGate = createStableSyncGate({
  maxAgeMs: Number.isFinite(stableMonitorResyncMs) ? Math.max(60_000, stableMonitorResyncMs) : 10 * 60_000,
});

async function syncMonitoredDeployments(userId, statuses = null, monitoredIds = null) {
  const rows = await listDeployments(userId);
  const monitored = rows.filter((row) => MONITORED.has(row.status) || row.resource_move_source_service_id);
  for (const row of monitored) monitoredIds?.add(row.id);
  // Motor satırları Coolify durum listesinde yoktur; kapı yalnız Coolify satırları içindir.
  const due = monitored.filter((row) => row.runtime === "ENGINE" || stableSyncGate.shouldSync(row, statuses));
  for (let start = 0; start < due.length; start += MAX_PARALLEL_SYNC) {
    await Promise.all(due.slice(start, start + MAX_PARALLEL_SYNC).map((row) =>
      syncStatus(userId, row.id)
        .then(() => stableSyncGate.record(row, statuses))
        .catch((error) => {
          stableSyncGate.forget(row.id);
          console.warn(`[deploy] ${row.id} senkronize edilemedi: ${error.message}`);
        }),
    ));
  }
  return due.length;
}

/** Panel kapalıyken de derleme sonucunu ve runtime çökmesini izler. */
/**
 * Yapışkan STOPPED'ı onarır: bizde STOPPED, Coolify'da çalışıyor (elle durdurma yok, askı/karantina/bağlı kaynak yok).
 * Yalnız DB durumunu Coolify'ın gösterdiğine düzeltir; hiçbir şey BAŞLATMAZ. Tur başına sınırlı, 10 dk'da bir satır.
 */
const STOPPED_HEAL_BATCH = 20;
async function healStickyStopped(statuses, monitoredIds) {
  if (!statuses) return 0;
  const rows = await sql`SELECT user_id, id, coolify_app_uuid FROM stopped_heal_candidates()`;
  const due = [];
  for (const row of rows) {
    monitoredIds.add(row.id);
    const gateRow = { id: row.id, status: "STOPPED", coolify_app_uuid: row.coolify_app_uuid, coolify_resource_kind: "APPLICATION" };
    if (coolify.applicationIsRunning({ status: statuses.get(row.coolify_app_uuid) }) && stableSyncGate.shouldSync(gateRow, statuses)) {
      due.push({ row, gateRow });
    }
  }
  for (const { row, gateRow } of due.slice(0, STOPPED_HEAL_BATCH)) {
    await syncStatus(row.user_id, row.id)
      .then(() => stableSyncGate.record(gateRow, statuses))
      .catch((error) => {
        stableSyncGate.forget(row.id);
        console.warn(`[deploy] ${row.id} yapışkan STOPPED onarılamadı: ${error.message}`);
      });
  }
  return Math.min(due.length, STOPPED_HEAL_BATCH);
}

export async function syncAllDeployments() {
  const owners = await sql`SELECT user_id FROM monitored_deployment_owners()`;
  // Tek liste isteği; alınamazsa her satır eskisi gibi tam eşitlenir (bkz. monitor-sync-gate.js).
  const statuses = await coolify.listApplicationStatuses().catch((error) => {
    console.warn(`[deploy] Coolify uygulama listesi alınamadı, tam tur: ${error.message}`);
    return null;
  });
  const monitoredIds = new Set();
  // Coolify'ı ani paralel isteklerle boğmamak için kullanıcıları sırayla işleriz.
  for (const owner of owners) {
    await syncMonitoredDeployments(owner.user_id, statuses, monitoredIds).catch((error) => {
      console.warn(`[deploy] arka plan senkronizasyonu başarısız (${owner.user_id}): ${error.message}`);
    });
  }
  await healStickyStopped(statuses, monitoredIds).catch((error) => {
    console.warn(`[deploy] yapışkan STOPPED taraması başarısız: ${error.message}`);
  });
  stableSyncGate.retain(monitoredIds);
  return owners.length;
}

export async function removeDeployment(userId, deploymentId, { detachAdopted = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted) {
    // Bağlı kaynak asla Coolify'dan silinmez. Hizmet sonlandırma/hesap temizliği yalnız panel satırını kaldırır.
    if (!detachAdopted) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
    await withUser(userId, (tx) => tx`DELETE FROM deployments WHERE id = ${deploymentId} AND adopted = true`);
    return;
  }
  const serviceLock = await acquireServiceMutationLocks([deployment.service_id]);

  try {
    // Coolify kaynağı silinince derleme geçmişi ve konteyner logu da gider;
    // hukuki arşiv için önce (sınırlı sürede, hata silmeyi engellemeden) kopyala.
    await captureBeforeRemoval(deployment);
    // Önce Coolify'dan: bizim satır silinip orada konteyner kalırsa kaynak
    // sızdırırız ve bir daha kimse ona ulaşamaz.
    await coolify.deleteResource(
      deployment.coolify_resource_kind,
      deployment.coolify_app_uuid,
    ).catch((error) => {
      // Coolify'da zaten yoksa devam et; başka hatada durmalıyız.
      if (error.status !== 404) {
        throw new DeployError(
          "RESOURCE_DELETE_FAILED",
          "Kaynaklar kaldırılamadı. Dağıtımları kontrol edip tekrar deneyin.",
        );
      }
    });

    // Motordaki iş yükü (satır COOLIFY'a dönmüş olsa da). Silinemezse satır kalır; yeniden deneme 404'ü "silindi" sayar.
    await runtime.removeWorkload(deployment).catch((error) => {
      console.warn(`[runtime] iş yükü silinemedi (${deployment.id}): ${error?.code || error?.name}`);
      throw new DeployError(
        "RESOURCE_DELETE_FAILED",
        "Kaynaklar kaldırılamadı. Dağıtımları kontrol edip tekrar deneyin.",
      );
    });

    if (deployment.source_provider === "GITLAB") {
      await gitlab.cleanupRepositoryAccess(userId, {
        projectId: deployment.source_project_id,
        deployKeyId: deployment.source_deploy_key_id,
        webhookId: deployment.source_webhook_id,
      }).catch((error) => console.warn(`[gitlab] uzak erişim temizlenemedi: ${error.message}`));
    }
    if (deployment.source_provider === "GITEA") {
      await giteaOAuth.cleanupRepositoryAccess(userId, {
        repositoryId: deployment.source_project_id,
        deployKeyId: deployment.source_deploy_key_id,
        webhookId: deployment.source_webhook_id,
      }).catch((error) => console.warn(`[gitea] deploy key temizlenemedi: ${error.message}`));
    }
    if (deployment.source_provider === "ZIP") {
      await zipUploads.discardUpload(userId, deployment.repo_url)
        .catch((error) => console.warn(`[zip-upload] depo temizlenemedi: ${String(error?.code || error?.name || "ERROR").slice(0, 60)}`));
    }
    if (deployment.coolify_private_key_uuid) {
      await coolify.deletePrivateKey(deployment.coolify_private_key_uuid).catch(() => {});
    }

    await withUser(userId, (tx) => tx`DELETE FROM deployments WHERE id = ${deploymentId}`);
    await reconcileServiceResources(userId, deployment.service_id).catch((error) => {
      console.warn(`[deploy] silme sonrası kaynak payı daha sonra uzlaştırılacak: ${error.message}`);
    });
    return true;
  } finally {
    await releaseServiceMutationLocks(serviceLock.serviceIds, serviceLock.token);
  }
}

/** Safe coarse diagnosis only; raw runtime logs remain behind account reauth. */
export async function getRuntimeDiagnosis(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (!["runtime_crash_loop", "runtime_unhealthy", "runtime_restarting"].includes(deployment.last_error)) return null;
  const key = `deploy:runtime-diagnosis:${deploymentId}:${deployment.latest_build?.id || "runtime"}`;
  const cached = await redisClient.get(key).catch(() => null);
  if (cached) { try { const parsed=JSON.parse(cached); if (typeof parsed.code === "string" && ["detected","possible"].includes(parsed.confidence)) return {code:parsed.code,confidence:parsed.confidence}; } catch {} }
  let raw;
  try {
    raw = deployment.runtime === "ENGINE" && isEngine(deployment)
      ? await runtime.runtimeLogs(deployment, 100)
      : await coolify.getResourceLogs(deployment.coolify_resource_kind || "APPLICATION", deployment.coolify_app_uuid, 100);
  } catch (error) {
    // Çökme döngüsündeki uygulamanın o an konteyneri yoktur: Coolify 400 "Application is not running" döner.
    // Bu beklenen bir durumdur (DEPLOY_ENGINE_UNAVAILABLE 502 + yönetici e-postası değil); tanı bilinmiyor sayılır.
    const msg = String(error?.body?.message || error?.message || "").toLowerCase();
    if (!(error?.status === 400 || error?.status === 404 || msg.includes("not running") || msg.includes("not found"))) throw error;
    raw = "";
  }
  const diagnosis = buildFailureDiagnosis(typeof raw === "string" ? raw : raw?.logs);
  await redisClient.set(key, JSON.stringify(diagnosis), { EX: 45 }).catch(() => {});
  return diagnosis;
}

export async function logs(userId, deploymentId, lines = 200) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (!deployment.coolify_app_uuid || ["STOPPED", "FAILED", "QUEUED", "BUILDING"].includes(deployment.status)) {
    return { logs: "" };
  }
  try {
    return await runtime.runtimeLogs(deployment, lines);
  } catch (error) {
    const msg = String(error?.body?.message || error?.message || "").toLowerCase();
    if (error?.status === 400 || error?.status === 404 || msg.includes("not running") || msg.includes("not found")) {
      return { logs: "" };
    }
    throw error;
  }
}

// ----------------------------------------------------------- derlemeler ---

/**
 * Coolify'ın derleme kaydını panelin anlayacağı biçime indirger.
 *
 * Süre ilk gerçek log zamanından hesaplanır; kuyruğa giriş zamanı başlangıç değildir.
 * Süren derlemede alan boş kalıyor ve geçen süreyi panel canlı sayıyor —
 * sunucudan saniye başı veri çekmenin anlamı yok.
 */
function toBuild(raw, { withLog = false, source } = {}) {
  let logEntries = [];
  try {
    const parsed = typeof raw.logs === "string" ? JSON.parse(raw.logs) : raw.logs;
    if (Array.isArray(parsed)) logEntries = parsed;
  } catch { /* Eski düz metin loglarda gerçek başlangıç bilinmiyor. */ }
  const status = String(raw.status || "").toLowerCase();
  const startValue = status === "queued" ? null : raw.started_at || logEntries.find((entry) => entry.timestamp)?.timestamp;
  const startDate = startValue ? new Date(startValue) : null;
  const startedAt = startDate && !Number.isNaN(startDate.getTime()) ? startDate : null;
  const finishedDate = raw.finished_at ? new Date(raw.finished_at) : null;
  const finishedAt = finishedDate && !Number.isNaN(finishedDate.getTime()) ? finishedDate : null;
  const output = logEntries.map((entry) => entry.output || "").join("\n");
  const startupWarning = /Missing script:\s*["']?start|No start command (?:could be )?found/i.test(output)
    ? "missing_start"
    : /^(?:#\d+\s+[\d.]+\s+)?>\s*(?:.*\s)?(?:next dev|nodemon)(?:\s|$)/m.test(output) ? "development_start" : null;

  return {
    id: raw.deployment_uuid,
    status,
    startupWarning,
    failureDiagnosis: ["failed", "error"].includes(status) ? buildFailureDiagnosis(raw.logs) : null,
    commit: raw.commit ? String(raw.commit).slice(0, 7) : null,
    commitMessage: raw.commit_message ?? null,
    startedAt: startedAt?.toISOString() ?? null,
    finishedAt: finishedAt?.toISOString() ?? null,
    durationSeconds:
      startedAt && finishedAt ? Math.max(0, Math.round((finishedAt - startedAt) / 1000)) : null,
    /** Elle mi tetiklendi yoksa git push mu — panelde ayırt edilebilsin. */
    trigger: buildTrigger(raw, source),
    forceRebuild: Boolean(raw.force_rebuild),
    /** Phase timeline (queued, source, build, image, start, health, switch, live); see deploy-phases.js. */
    phases: derivePhases(raw, logEntries),
    ...(withLog ? { log: cleanBuildLog(raw.logs) } : {}),
  };
}

/**
 * Derleme kaydı Coolify'da JSON dizisi olarak duruyor: her satır bir
 * `{ output, type, timestamp }` nesnesi. Panelde okunabilir düz metne
 * çeviriyoruz; ayrıştırılamıyorsa ham metin olduğu gibi geçiyor.
 */
function cleanBuildLog(raw) {
  if (!raw) return "";

  let lines;
  try {
    const parsed = JSON.parse(raw);
    lines = Array.isArray(parsed) ? parsed.map((entry) => entry.output ?? "") : [String(raw)];
  } catch {
    lines = [String(raw)];
  }

  return sanitizeBuildLog(lines
    .join("\n")
    // Coolify ANSI kaçışlarını yarım temizliyor; kalan öksüz parçalar
    // (bkz. coolify.js) burada da düşürülüyor.
    .replace(/\[?\d*(?:;\d+){2,}m/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim());
}

/** Bir dağıtımın derleme geçmişi. Kayıt metinleri listede taşınmıyor. */
export async function listBuilds(userId, deploymentId, page = {}) {
  const skip = Math.max(0, Math.min(1_000_000_000, Math.trunc(Number(page.skip) || 0)));
  const take = Math.max(1, Math.min(100, Math.trunc(Number(page.take) || 20)));
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  if (deployment.coolify_resource_kind === "SERVICE") {
    const events = await withUser(userId, (tx) => tx`
      SELECT * FROM deployment_events
      WHERE deployment_id = ${deploymentId}
      ORDER BY created_at DESC, id DESC LIMIT ${take} OFFSET ${skip}
    `);
    return events.map((event) => ({
      id: `event:${event.id}`,
      status: event.status === "FAILED" ? "failed" : event.status === "QUEUED" ? "queued" : "finished",
      commit: null,
      commitMessage: event.action,
      startedAt: event.created_at?.toISOString?.() ?? event.created_at,
      finishedAt: event.finished_at?.toISOString?.() ?? event.finished_at,
      durationSeconds: event.finished_at
        ? Math.max(0, Math.round((new Date(event.finished_at) - new Date(event.created_at)) / 1000))
        : null,
      trigger: "MANUAL",
      forceRebuild: false,
    }));
  }
  const raw = deployment.runtime === "ENGINE" && isEngine(deployment)
    // İş yükü motorda artık yoksa geçmiş arşivden gelir.
    ? await runtime.listBuilds(deployment, { skip, take }).catch((error) => { if (error?.status !== 404) throw error; return []; })
    : await coolify.listApplicationDeployments(deployment.coolify_app_uuid, { skip, take });
  const list = Array.isArray(raw) ? raw : (raw?.deployments ?? []);
  // shortcut: yalnız arşivde kalan motor derlemeleri ilk sayfanın sonuna eklenir; sayfalanmaları gerekirse burası birleştirilmiş sayfalamaya döner.
  if (skip === 0 && deployment.engine_workload_id && list.length < take) {
    list.push(...await archivedEngineBuilds(deployment.id, { skip: list.map((entry) => entry.deployment_uuid), take: take - list.length }));
  }
  const sources = await buildTriggerSources(deployment.coolify_app_uuid, list.map((entry) => entry.deployment_uuid));
  const builds = list.map((entry) => toBuild(entry, { source: sources.get(entry.deployment_uuid) }));
  if (skip !== 0) return builds;
  // Günlük push tavanı nedeniyle başlatılmayan push'lar Coolify'da kayıt bırakmaz; nedeni geçmişte görünsün.
  const skipped = await withUser(userId, (tx) => tx`
    SELECT id, detail, created_at FROM deployment_events
    WHERE user_id = ${userId} AND deployment_id = ${deploymentId} AND action = ${PUSH_RATE_LIMITED_ACTION}
      AND created_at > NOW() - INTERVAL '7 days'
    ORDER BY created_at DESC LIMIT 5
  `).catch(() => []);
  const notices = skipped.map((event) => toBuild({
    deployment_uuid: `event:${event.id}`, status: "cancelled", is_webhook: true,
    commit_message: event.detail, started_at: event.created_at, finished_at: event.created_at, logs: "[]",
  }, { source: "PUSH" }));
  // Sıra korunur: başlangıcı olmayan (kuyruktaki) derlemeler en üstte kalır, bildirimler tarihe göre araya girer.
  const merged = [...builds];
  for (const notice of notices) {
    const at = merged.findIndex((build) => build.startedAt && build.startedAt < notice.startedAt);
    if (at === -1) merged.push(notice); else merged.splice(at, 0, notice);
  }
  return merged;
}

export { selectRollbackOptions };

export async function listRollbackOptions(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION") {
    return [];
  }
  if (isEngine(deployment)) {
    // Motor: yayındaki ve daha önce yayında olmuş sürümler; kimlik `engine-<sürüm>` (imaj motorda tutulur).
    return (await runtime.rollbackTargets(deployment)).filter((target) => target.commit).slice(0, 5)
      .map((target) => ({ ...target, shortCommit: target.commit.slice(0, 7) }));
  }

  const [raw, historyRaw] = await Promise.all([
    coolify.listApplicationRollbackImages(deployment.coolify_app_uuid),
    coolify.listApplicationDeployments(deployment.coolify_app_uuid),
  ]);
  return selectRollbackOptions(raw, historyRaw);
}

const isGitHubUrl = (value) => {
  try { return new URL(String(value || "")).hostname.toLowerCase() === "github.com"; }
  catch { return false; }
};

// allowPublic yalnız salt-okunur commit karşılaştırması içindir: herkese açık
// GitHub depoları listelenebilir ama commit'ten dağıtım/dal seçimi desteklenmez.
function commitProvider(deployment, { allowPublic = false } = {}) {
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  if (provider === "GITEA" && deployment.source_project_id) return "GITEA_OAUTH";
  if (internalGiteaCloneUrl(deployment.repo_url)) return "GITEA";
  if (allowPublic && provider === "PUBLIC" && isGitHubUrl(deployment.repo_url)) return "GITHUB_PUBLIC";
  if (provider === "GITHUB" && deployment.repo_url) return "GITHUB";
  if (provider === "GITLAB" && deployment.source_project_id) return "GITLAB";
  throw new DeployError(
    "COMMIT_DEPLOY_UNSUPPORTED",
    "Commit geçmişinden dağıtım yalnız desteklenen Git sağlayıcılarında kullanılabilir",
  );
}

/** Kullanıcının bağlı sağlayıcısından dalın son commit'lerini getirir. */
export async function listRepositoryCommits(userId, deploymentId, commitRef = null, { allowPublic = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION") {
    throw new DeployError("COMMIT_DEPLOY_UNSUPPORTED", "Bu kaynak türünde commit seçilemez");
  }
  // Eski GitHub kayıtlarında Coolify kurulum kimliği ilk commit listesinden
  // önce de onarılabilmeli; aksi halde listeleme gereksiz yere yeniden
  // bağlanma hatası verirken aynı kaydın deploy işlemi çalışıyordu.
  await assertDeploymentSourceAccess(userId, deployment, { repairLegacy: true });

  const provider = commitProvider(deployment, { allowPublic });
  const ref = commitRef && /^[a-f\d]{7,40}$/i.test(commitRef) ? commitRef : deployment.branch;
  try {
    if (provider === "GITHUB_PUBLIC") {
      return await github.listPublicRepositoryCommits(userId, deployment.repo_url, ref, 50);
    }
    if (provider === "GITHUB") {
      return await github.listRepositoryCommits(userId, deployment.repo_url, ref, 50);
    }
    if (provider === "GITLAB") {
      return await gitlab.listRepositoryCommits(userId, deployment.source_project_id, ref, 50);
    }
    if (provider === "GITEA_OAUTH") {
      return await giteaOAuth.listRepositoryCommits(userId, deployment.source_project_id, ref, 50);
    }
    return await gitea.listRepositoryCommits(deployment.repo_url, ref, 50);
  } catch (error) {
    if (error instanceof github.GitHubError || error instanceof gitlab.GitLabError || error instanceof gitea.GiteaError || error instanceof giteaOAuth.GiteaOAuthError) {
      throw new DeployError(error.code, error.message, rateLimitDetails(error));
    }
    throw error;
  }
}

export async function deploymentCommitStatus(userId, deploymentId, { refresh = false } = {}) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  // Changes to the source, branch or latest attempt must never reuse old evidence.
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify([
    deployment.last_deployed_at, deployment.branch, deployment.repo_url,
    deployment.source_provider, deployment.source_project_id, deployment.source_installation_id,
    deployment.coolify_app_uuid, deployment.latest_build?.id,
    deployment.latest_build?.status, deployment.latest_build?.commit,
  ])).digest("hex");
  const key = `deploy:commit-status:v2:${userId}:${deploymentId}:${fingerprint}`;
  return cachedCommitStatus(key, async () => {
    const cached = refresh ? null : await redisClient.get(key).catch(() => null);
    if (cached) { try { return JSON.parse(cached); } catch { /* Recover a corrupt cache entry. */ } }
    const attempt = deployment.latest_build;
    const recorded = attempt?.status === "finished" && /^[a-f\d]{7,40}$/i.test(attempt.commit || "") ? attempt.commit : null;
    // Runtime sync already persisted this successful publication. A normal dashboard
    // read needs Git only, not another Coolify history/trigger-store round trip.
    const [source, history] = await Promise.allSettled([
      listRepositoryCommits(userId, deploymentId, null, { allowPublic: true }),
      recorded ? Promise.resolve([]) : listBuilds(userId, deploymentId, { take: 100 }),
    ]);
    const commits = source.status === "fulfilled" ? source.value : [];
    const builds = history.status === "fulfilled" ? history.value : [];
    const sourceError = source.status === "rejected" ? commitSourceError(source.reason?.code) : null;
    // Erişim/yeniden bağlanma/hız sınırı gibi kaynak sorunları 200 + sourceError olarak döner: panel bu
    // yoklamayı arka planda yapar, 403/429 her seferinde tarayıcı konsoluna hata olarak düşüyordu.
    const quietSourceError = ["GIT_RECONNECT_REQUIRED", "GIT_ACCESS_FORBIDDEN", "GIT_RATE_LIMITED"].includes(sourceError);
    if (source.status === "rejected" && history.status === "rejected" && !quietSourceError) throw source.reason;
    const latest = commits[0]?.sha ?? null;
    const deployed = recorded ?? builds.find(build => build.status === "finished" && /^[a-f\d]{7,40}$/i.test(build.commit || ""))?.commit ?? null;
    let state = commitRelation(latest, deployed, commits);
    if (state === "different" && deployed) {
      const history = await listRepositoryCommits(userId, deploymentId, deployed, { allowPublic: true }).catch(() => []);
      state = commitRelation(latest, deployed, commits, history);
    }
    const result = { state, latest, deployed, branch: deployment.branch, sourceError, checkedAt: new Date().toISOString() };
    // Hız sınırında bekleme süresi kadar (10–180 sn) sakla: sınır bitene dek GitHub'a yeniden sorulmaz.
    const retryAfter = sourceError === "GIT_RATE_LIMITED" ? Number(source.reason?.retryAfterSeconds) : 0;
    if (retryAfter > 0) result.retryAfterSeconds = Math.ceil(retryAfter);
    await redisClient.set(key, JSON.stringify(result), { EX: sourceError ? (retryAfter > 0 ? Math.min(180, Math.max(10, Math.ceil(retryAfter))) : 10) : 180 }).catch(() => {});
    return result;
  }, 180_000, refresh);
}

/** Kullanıcının yetkili kaynak sağlayıcısından gerçek dal listesini getirir. */
export async function listRepositoryBranches(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION") {
    return [deployment.branch];
  }
  await assertDeploymentSourceAccess(userId, deployment, { repairLegacy: true });

  const provider = commitProvider(deployment);
  try {
    const branches = provider === "GITHUB"
      ? await github.listRepositoryBranches(userId, deployment.repo_url)
      : provider === "GITLAB"
        ? await gitlab.listRepositoryBranches(userId, deployment.source_project_id)
        : provider === "GITEA_OAUTH"
          ? await giteaOAuth.listRepositoryBranches(userId, deployment.source_project_id)
          : await gitea.listRepositoryBranches(deployment.repo_url);
    return [...new Set([deployment.branch, ...branches].filter(Boolean))];
  } catch (error) {
    if (error instanceof github.GitHubError || error instanceof gitlab.GitLabError || error instanceof gitea.GiteaError || error instanceof giteaOAuth.GiteaOAuthError) {
      throw new DeployError(error.code, error.message, rateLimitDetails(error));
    }
    throw error;
  }
}

async function resolveRepositoryCommit(userId, deployment, ref) {
  const provider = commitProvider(deployment);
  try {
    if (provider === "GITHUB") return await github.repositoryCommit(userId, deployment.repo_url, ref);
    if (provider === "GITLAB") return await gitlab.repositoryCommit(userId, deployment.source_project_id, ref);
    if (provider === "GITEA_OAUTH") return await giteaOAuth.repositoryCommit(userId, deployment.source_project_id, ref);
    return await gitea.repositoryCommit(deployment.repo_url, ref);
  } catch (error) {
    if (error instanceof github.GitHubError || error instanceof gitlab.GitLabError || error instanceof gitea.GiteaError || error instanceof giteaOAuth.GiteaOAuthError) {
      throw new DeployError(
        ["GITEA_UNAVAILABLE", "GITEA_NOT_CONFIGURED"].includes(error.code)
          ? error.code
          : ["GITHUB_REPO_FORBIDDEN", "GITLAB_REPO_FORBIDDEN", "GITEA_REPO_FORBIDDEN"].includes(error.code)
          ? error.code
          : "COMMIT_NOT_FOUND",
        error.message,
      );
    }
    throw error;
  }
}

/**
 * Hazır imajı olmayan commit'i kaynaktan yeniden derler.
 *
 * Coolify'ın genel deploy API'si commit parametresi kabul etmiyor. Uygulamanın
 * commit pinini yalnız kuyruğa alma süresince değiştiriyoruz; Coolify kuyruğu
 * tam SHA'yı kendi kaydına aldıktan sonra önceki değer hemen geri yükleniyor.
 */
/**
 * SHA yapılandırılmış dalın geçmişinde olmalı: GitHub'da fork'larla paylaşılan nesne deposu
 * yüzünden yalnız fork'ta bulunan SHA da çözülebilir. GitHub (compare) ve GitLab (refs?type=branch)
 * için doğrulanır; Gitea depoları nesne deposu paylaşmadığı ve eşdeğer ata sorgusu sunmadığı için
 * Gitea'da yalnız depo-içi çözümleme (`resolveRepositoryCommit`) geçerlidir.
 */
async function assertCommitOnConfiguredBranch(userId, deployment, sha) {
  const provider = commitProvider(deployment);
  let reachable = true;
  try {
    if (provider === "GITHUB") reachable = await github.commitReachableFromBranch(userId, deployment.repo_url, sha, deployment.branch);
    else if (provider === "GITLAB") reachable = await gitlab.commitReachableFromBranch(userId, deployment.source_project_id, sha, deployment.branch);
  } catch (error) {
    if (error instanceof github.GitHubError) throw new DeployError(error.code, error.message, rateLimitDetails(error));
    if (error instanceof gitlab.GitLabError) throw new DeployError(error.code, error.message);
    throw error;
  }
  if (!reachable) throw new DeployError("COMMIT_NOT_ON_BRANCH", "Commit yapılandırılmış dalın geçmişinde değil");
}

export async function deployRepositoryCommit(userId, deploymentId, ref) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertServiceOperable(deployment);
  await assertDeploymentSourceAccess(userId, deployment, { repairLegacy: true });
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION") {
    throw new DeployError("COMMIT_DEPLOY_UNSUPPORTED", "Bu kaynak türünde commit seçilemez");
  }
  if (!/^[0-9a-f]{7,40}$/i.test(String(ref || ""))) {
    throw new DeployError("COMMIT_INVALID", "Geçerli bir commit SHA girin");
  }

  const target = await resolveRepositoryCommit(userId, deployment, String(ref));
  if (!/^[0-9a-f]{40}$/i.test(target.sha)) {
    throw new DeployError("COMMIT_NOT_FOUND", "Commit bulunamadı");
  }

  await assertCommitOnConfiguredBranch(userId, deployment, target.sha);

  await acquireBuildSlot(userId, deploymentId);
  let queued = false;
  let previousCommit = "HEAD";
  let pinned = false;
  try {
    if (isEngine(deployment)) {
      // Motor commit'i deploy gövdesindeki `ref` ile alır; Coolify'daki gibi kalıcı sabitleme/geri alma yok.
      await runtime.deploy(deployment, { ref: target.sha, actorUserId: userId });
    } else {
    const application = await coolify.getApplication(deployment.coolify_app_uuid);
    previousCommit = String(application?.git_commit_sha || "HEAD");
    await coolify.setApplicationCommit(deployment.coolify_app_uuid, target.sha);
    pinned = true;
    await coolify.triggerDeploy(deployment.coolify_app_uuid, { force: false, source: "MANUAL", actorUserId:userId });
    }
    queued = true;
    await recordEvent(
      userId,
      deploymentId,
      "COMMIT_DEPLOY",
      "QUEUED",
      `Commit ${target.shortSha}: ${target.message}`.slice(0, 500),
    ).catch((error) =>
      console.warn(`[deploy] commit dağıtım olayı kaydedilemedi: ${error.message}`),
    );
  } catch (error) {
    if (!queued) await releaseBuildSlot(userId, deploymentId);
    throw error;
  } finally {
    if (pinned) {
      try {
        await coolify.setApplicationCommit(deployment.coolify_app_uuid, previousCommit);
      } catch (firstError) {
        try {
          await coolify.setApplicationCommit(deployment.coolify_app_uuid, previousCommit);
        } catch (secondError) {
          console.error(
            `[deploy] ${deploymentId} commit pini geri yüklenemedi: ${secondError.message || firstError.message}`,
          );
        }
      }
    }
  }
  return setStatus(userId, deploymentId, "BUILDING");
}

/**
 * Geçmişteki bir build'in sunucuda tutulan imajına geri döner.
 *
 * İstemciden commit SHA almıyoruz: opak build kimliğini bu uygulamanın
 * Coolify geçmişinde yeniden doğruluyor, commit'i sağlayıcı kaydından
 * çıkarıyor ve ayrıca rollback envanterinde hâlâ bulunduğunu kanıtlıyoruz.
 */
export async function rollbackBuild(userId, deploymentId, buildId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");
  assertServiceOperable(deployment);
  if (String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase() !== "APPLICATION") {
    throw new DeployError("ROLLBACK_UNSUPPORTED", "Bu kaynak türünde eski sürüme dönüş desteklenmiyor");
  }
  if (!COOLIFY_BUILD_ID.test(String(buildId || ""))) {
    throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  }
  if (isEngine(deployment)) return rollbackEngineBuild(userId, deployment, buildId);

  const listedRaw = await coolify.listApplicationDeployments(deployment.coolify_app_uuid);
  const listed = Array.isArray(listedRaw) ? listedRaw : (listedRaw?.deployments ?? []);
  // "previous" = yayındaki sürümden önceki bilinen-iyi sürüm; kimlik, aşağıdaki doğrulamalara girmeden önce çözülür.
  if (String(buildId).toLowerCase() === ROLLBACK_PREVIOUS) {
    const previous = previousKnownGoodBuild(await listRollbackOptions(userId, deploymentId), listed);
    if (!previous) {
      throw new DeployError(
        "ROLLBACK_IMAGE_UNAVAILABLE",
        "Geri dönülecek önceki başarılı sürüm sunucuda tutulmuyor",
      );
    }
    buildId = previous.buildId;
  }
  const listedBuild = listed.find((entry) => entry.deployment_uuid === buildId);
  if (!listedBuild) throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");

  const rawBuild = await coolify.getDeployment(buildId);
  const status = String(rawBuild?.status || listedBuild?.status || "").toLowerCase();
  const commit = String(rawBuild?.commit || listedBuild?.commit || "");
  if (status !== "finished" || !/^[0-9a-f]{7,64}$/i.test(commit)) {
    throw new DeployError("ROLLBACK_BUILD_INVALID", "Yalnız başarıyla tamamlanmış commit'lere dönülebilir");
  }

  const options = await listRollbackOptions(userId, deploymentId);
  const target = options.find(
    (option) => !option.isCurrent && commitMatches(option.commit, commit),
  );
  if (!target) {
    throw new DeployError(
      "ROLLBACK_IMAGE_UNAVAILABLE",
      "Bu commit'in imajı artık sunucuda tutulmuyor veya zaten yayında",
    );
  }

  await acquireBuildSlot(userId, deploymentId);
  try {
    await coolify.rollbackApplication(deployment.coolify_app_uuid, target.commit);
    await recordEvent(userId, deploymentId, "ROLLBACK", "QUEUED", `Commit ${target.shortCommit}`);
  } catch (error) {
    await releaseBuildSlot(userId, deploymentId);
    throw error;
  }
  return setStatus(userId, deploymentId, "BUILDING");
}

/** Motor satırı geri dönüşü: hedef sürüm bu iş yükünün geçmişinde ve daha önce başarıyla yayınlanmış olmalı (motor da doğrular). */
async function rollbackEngineBuild(userId, deployment, buildId) {
  const history = await runtime.listBuilds(deployment, { skip: 0, take: 50 });
  // "previous": yayındakinden farklı imajlı en yeni sürüm; yeniden başlatma aynı imajla sürüm açtığı için sıraya bakılmaz.
  const wanted = String(buildId).toLowerCase() === ROLLBACK_PREVIOUS
    ? (await runtime.rollbackTargets(deployment)).find((entry) => !entry.isCurrent)?.buildId : buildId;
  const target = history.find((entry) => entry.deployment_uuid === wanted);
  if (!target) throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  if (target.status !== "finished") throw new DeployError("ROLLBACK_BUILD_INVALID", "Yalnız başarıyla tamamlanmış sürümlere dönülebilir");
  if (target.image_purged) throw new DeployError("ROLLBACK_IMAGE_UNAVAILABLE", "Bu sürümün imajı artık sunucuda tutulmuyor");
  await acquireBuildSlot(userId, deployment.id);
  try {
    await runtime.rollback(deployment, releaseIdOf(target.deployment_uuid));
    await recordEvent(userId, deployment.id, "ROLLBACK", "QUEUED", `Sürüm ${target.deployment_uuid}`);
  } catch (error) {
    await releaseBuildSlot(userId, deployment.id);
    throw error;
  }
  return setStatus(userId, deployment.id, "BUILDING");
}

/** Yalnız bu kullanıcının bu uygulamasına ait süren/sıradaki build iptal edilebilir. */
export async function cancelBuild(userId, deploymentId, buildId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.coolify_resource_kind === "SERVICE" || !COOLIFY_BUILD_ID.test(String(buildId || ""))) {
    throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  }
  const viaEngine = deployment.runtime === "ENGINE" && isEngine(deployment);
  const raw = viaEngine ? await runtime.listBuilds(deployment) : await coolify.listApplicationDeployments(deployment.coolify_app_uuid);
  const list = Array.isArray(raw) ? raw : (raw?.deployments ?? []);
  const build = list.find((entry) => entry.deployment_uuid === buildId);
  if (!build) throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  if (!["queued", "in_progress", "running"].includes(build.status)) {
    throw new DeployError("BUILD_NOT_RUNNING", "Bu derleme artık sürmüyor");
  }
  if (viaEngine) await runtime.cancelBuild(deployment, buildId);
  else await coolify.cancelDeployment(buildId);
  // İptal gerçekleştiyse sonraki senkronizasyon hatası iptali başarısız göstermez.
  return syncStatus(userId, deploymentId).catch(() => findDeployment(userId, deploymentId));
}

/** Tek derlemenin kaydı. */
export async function getBuild(userId, deploymentId, buildId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  if (deployment.coolify_resource_kind === "SERVICE") {
    const eventId = String(buildId).startsWith("event:") ? String(buildId).slice(6) : "";
    // Biçimi bozuk bir kimlik veritabanına gitmeden reddedilir; aksi hâlde
    // `uuid` sütununa geçersiz bir metin geçince Postgres tip hatası fırlatır
    // ve bu, 404 yerine 500 olarak dışarı sızar.
    if (!UUID.test(eventId)) {
      throw new DeployError("BUILD_NOT_FOUND", "İşlem kaydı bulunamadı");
    }
    const [event] = await withUser(userId, (tx) => tx`
      SELECT * FROM deployment_events
      WHERE id = ${eventId} AND deployment_id = ${deploymentId}
    `);
    if (!event) throw new DeployError("BUILD_NOT_FOUND", "İşlem kaydı bulunamadı");
    return serviceEventBuild(event, buildId);
  }

  if (!COOLIFY_BUILD_ID.test(String(buildId || ""))) {
    throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  }

  // Motor derlemesi: sürüm numarası iş yüküne özeldir, sahiplik satırdan gelir. Motor kaydı ya da günlüğü
  // attıysa (ya da satır COOLIFY'a döndüyse) arşivdeki kopya okunur.
  if (deployment.engine_workload_id && releaseIdOf(buildId)) return engineBuild(deployment, buildId);

  // Kimliği bilinen başka bir müşterinin build kaydı doğrudan Coolify'dan
  // okunamasın. Önce build'in gerçekten bu uygulamanın listesinde olduğunu
  // kanıtlıyoruz; uygulama adı kullanıcı tarafından değiştirilebildiği için
  // yalnız `application_name` karşılaştırması güvenilir bir sahiplik sınırı
  // değildir.
  const listedRaw = await runtime.listBuilds(deployment);
  const listed = Array.isArray(listedRaw) ? listedRaw : (listedRaw?.deployments ?? []);
  if (!listed.some((entry) => entry.deployment_uuid === buildId)) {
    throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  }

  const raw = await runtime.buildLog(deployment, buildId);
  const sources = await buildTriggerSources(deployment.coolify_app_uuid, [buildId]);
  return toBuild(raw, { withLog: true, source: sources.get(buildId) });
}

async function engineBuild(deployment, buildId) {
  let raw = null;
  let failure = null;
  if (isEngine(deployment)) {
    raw = await runtime.buildLog(deployment, buildId).catch((error) => {
      if (error?.status !== 404) failure = error;
      return null;
    });
  }
  if (!raw || raw.logs === "[]") {
    const [archived] = await archivedEngineBuilds(deployment.id, { buildId });
    raw = archived ?? raw;
  }
  if (!raw) throw failure ?? new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  const sources = await buildTriggerSources(deployment.coolify_app_uuid, [buildId]);
  return toBuild(raw, { withLog: true, source: sources.get(buildId) });
}

// ------------------------------------------------------- ortam değişkeni ---

/**
 * Ortam değişkenleri Coolify'da tutuluyor, bizim veritabanımızda değil.
 *
 * Bilinçli bir tercih: bunlar veritabanı parolası, API anahtarı gibi
 * sırlar. İki yerde birden tutmak, sızma yüzeyini ikiye katlamak demek.
 * Konteyneri ayağa kaldıran taraf zaten Coolify; sırrın orada durması
 * yeterli. Biz yalnızca hangi dağıtıma ait olduğunu biliyoruz.
 */

/** Değişken adı kabuk ortamına gireceği için biçimi sınırlı. */
const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/i;

/** Derleme sınırı değişkenlerini yalnız plan senkronu yazar; müşteri görmez, yazamaz, silemez (yükseltmeden kaçınma önlemi). */
const isBuildLimitKey = (key) => BUILD_LIMIT_ENV_KEYS.includes(String(key ?? "").trim().toUpperCase());

const ENGINE_ENV_REFUSALS = {
  RESERVED_KEY: ["ENV_KEY_RESERVED", "PORT değişkenini platform yazar; portu derleme ayarlarından değiştirin"],
  VALUE_TOO_LONG: ["ENV_VALUE_TOO_LONG", "Değişken değeri en fazla 16 KB olabilir"],
};

export async function listEnv(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (isEngine(deployment)) return (await runtime.listEnvEntries(deployment)).filter((env) => !isBuildLimitKey(env.key));

  const all = await coolify.listResourceEnvs(
    deployment.coolify_resource_kind,
    deployment.coolify_app_uuid,
  );
  if (!Array.isArray(all)) return [];

  // Coolify her değişkeni iki kez döndürüyor: biri normal, biri önizleme
  // (pull request) ortamı için. Panelde önizleme kavramı yok, tekrar
  // göstermek kafa karıştırır.
  return all
    .filter((env) => !env.is_preview && !isBuildLimitKey(env.key))
    .map(({ uuid, key, value, is_literal, is_multiline, is_buildtime }) => ({
      uuid,
      key,
      value,
      is_literal,
      is_multiline,
      is_buildtime: is_buildtime === true,
    }));
}

export async function setEnvVar(userId, deploymentId, key, value, buildTime) {
  if (!ENV_KEY.test(String(key || ""))) {
    throw new DeployError(
      "ENV_KEY_INVALID",
      "Değişken adı harf ya da alt çizgiyle başlamalı; harf, rakam ve alt çizgi içerebilir",
    );
  }

  if (isBuildLimitKey(key)) throw new DeployError("ENV_KEY_RESERVED", "Bu değişken adı platform tarafından yönetilir");
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");

  const viaEngine = isEngine(deployment);
  const previous = (viaEngine ? await runtime.listEnvEntries(deployment) : await coolify.listResourceEnvs(deployment.coolify_resource_kind, deployment.coolify_app_uuid))
    .find(env => env.key === key && !env.is_preview);
  let scope;
  try { scope = environmentScope(key, buildTime, previous, deployment.build_pack); }
  catch { throw new DeployError("ENV_SCOPE_INVALID", "Değişkenin derleme seçimini kontrol edin"); }
  try { validateDatabaseProtocol(key,value); } catch { throw new DeployError("ENV_DATABASE_PROTOCOL", "Veritabanı bağlantısı HTTP adresi olamaz"); }
  const literalValue=String(value??"");
  if (viaEngine) {
    const entry = engineEnvValue(key, literalValue, scope.options.is_buildtime);
    if (entry.refused) throw new DeployError(...ENGINE_ENV_REFUSALS[entry.refused]);
    await runtime.changeEnv(deployment, { set: { [key]: entry } });
    return { applyMode: scope.applyMode };
  }
  await coolify.setResourceEnv(deployment.coolify_resource_kind, deployment.coolify_app_uuid, key, literalValue,
    {...scope.options, is_multiline:literalValue.includes("\n")});
  return {applyMode:deployment.coolify_resource_kind==="SERVICE"?"REBUILD":scope.applyMode};
}

export async function removeEnvVar(userId, deploymentId, envUuid) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");

  if (isEngine(deployment)) {
    const names = await runtime.listEnvNames(deployment);
    if (!names.includes(envUuid) || isBuildLimitKey(envUuid)) throw new DeployError("ENV_NOT_FOUND", "Ortam değişkeni bulunamadı");
    return runtime.changeEnv(deployment, { unset: [envUuid] });
  }
  try {
    const envs = await coolify.listResourceEnvs(
      deployment.coolify_resource_kind, deployment.coolify_app_uuid,
    );
    // Derleme sınırı değişkeni müşteriye görünmez: varlığı sızdırılmaz, silinemez.
    if (!Array.isArray(envs) || !envs.some((env) => env.uuid === envUuid && !isBuildLimitKey(env.key))) {
      throw new DeployError("ENV_NOT_FOUND", "Ortam değişkeni bulunamadı");
    }
    return await coolify.deleteResourceEnv(
      deployment.coolify_resource_kind,
      deployment.coolify_app_uuid,
      envUuid,
    );
  } catch (error) {
    // Olmayan değişkeni silmek altyapı arızası değil. Ham CoolifyError
    // bırakılırsa panel "altyapıya ulaşılamıyor" diye korkutucu bir mesaj
    // gösteriyordu.
    if (error.status === 404) {
      throw new DeployError("ENV_NOT_FOUND", "Ortam değişkeni bulunamadı");
    }
    throw error;
  }
}

/**
 * Birden çok değişkeni tek çağrıda yazar (`.env` yükleme).
 *
 * Geçersiz adlar sessizce atlanmıyor, geri bildiriliyor: kullanıcı hangi
 * satırın işlenmediğini bilmeli. Bir değişken yazılamazsa diğerleri
 * durmuyor — yarısı geçmiş bir dosyayı baştan yüklemek zorunda kalmasın.
 */
export async function setEnvBulk(userId, deploymentId, vars) {
  if (!Array.isArray(vars) || vars.length === 0) {
    throw new DeployError("ENV_EMPTY", "Yazılacak değişken yok");
  }
  if (vars.length > 200) {
    throw new DeployError("ENV_TOO_MANY", "Tek seferde en fazla 200 değişken yüklenebilir");
  }

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  if (deployment.adopted === true) throw new DeployError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır");

  for (const entry of vars) {
    try { validateDatabaseProtocol(String(entry?.key??"").trim(),entry?.value); }
    catch { throw new DeployError("ENV_DATABASE_PROTOCOL", "Veritabanı bağlantısı HTTP adresi olamaz"); }
  }
  const saved = [];
  const skipped = [];
  let applyMode = "RESTART";
  const viaEngine = isEngine(deployment);
  const engineSet = {};
  const previousEnvs = viaEngine ? await runtime.listEnvEntries(deployment) : await coolify.listResourceEnvs(deployment.coolify_resource_kind, deployment.coolify_app_uuid);

  for (const entry of vars) {
    const key = String(entry?.key ?? "").trim();
    if (!ENV_KEY.test(key)) {
      skipped.push({ key: key.slice(0, 64), reason: "INVALID_KEY" });
      continue;
    }
    if (isBuildLimitKey(key)) {
      skipped.push({ key, reason: "RESERVED_KEY" });
      continue;
    }

    try {
      const previous=previousEnvs.find(env=>env.key===key&&!env.is_preview);
      const scope=environmentScope(key,entry.buildTime,previous,deployment.build_pack);
      if(scope.applyMode==="REBUILD")applyMode="REBUILD";
      if (viaEngine) {
        const { refused, ...engineEntry } = engineEnvValue(key, String(entry.value ?? ""), scope.options.is_buildtime);
        if (refused) skipped.push({ key, reason: refused });
        else engineSet[key] = engineEntry;
        continue;
      }
      // Değer sır olabilir; hata mesajına bile konmuyor.
      await coolify.setResourceEnv(
        deployment.coolify_resource_kind,
        deployment.coolify_app_uuid,
        key,
        String(entry.value ?? ""),
        {...scope.options,is_multiline:String(entry.value??"").includes("\n")},
      );
      saved.push(key);
    } catch (error) {
      console.warn(`[deploy] ${key} yazılamadı: ${error.message}`);
      skipped.push({ key, reason: "WRITE_FAILED" });
    }
  }

  if (viaEngine && Object.keys(engineSet).length) {
    await runtime.changeEnv(deployment, { set: engineSet });
    saved.push(...Object.keys(engineSet));
  }

  return { saved: saved.length, skipped, applyMode:deployment.coolify_resource_kind==="SERVICE"?"REBUILD":applyMode };
}

/** SERVICE (compose) türündeki işlem kaydını derleme biçimine çevirir; başarısızsa nedeni de teşhis edilir. */
export function serviceEventBuild(event, buildId) {
  const finished = event.finished_at ?? event.created_at;
  const status = event.status === "FAILED" ? "failed" : event.status === "QUEUED" ? "queued" : "finished";
  return {
    id: buildId,
    status,
    startupWarning: null,
    failureDiagnosis: status === "failed" ? buildFailureDiagnosis(event.detail) : null,
    commit: null,
    commitMessage: event.action,
    startedAt: event.created_at?.toISOString?.() ?? event.created_at,
    finishedAt: finished?.toISOString?.() ?? finished,
    durationSeconds: Math.max(0, Math.round((new Date(finished) - new Date(event.created_at)) / 1000)),
    trigger: "MANUAL",
    forceRebuild: false,
    log: event.detail || `DeployVera işlemi: ${event.action}`,
  };
}

const runtimeDeps = runtimeSwitchDeps({
  findDeployment,
  getApplication: coolify.getApplication,
  listStorages: coolify.listApplicationStorages,
  listEnvs: coolify.listEnvs,
  countManaged: async (userId, id) => (await managedLifecycleResources(userId, id)).length,
  // Proje sahibinin (services.user_id) bu kimliklerdeki veritabanları; sürüm için Coolify'daki imaj adı okunur, okunamazsa boş kalır.
  listOwnDatabases: async (userId, deployment, uuids) => Promise.all((await withUser(userId, (tx) => tx`
    SELECT md.name, md.engine::text, md.coolify_uuid::text
    FROM managed_databases md JOIN services s ON s.id = md.service_id
    WHERE md.coolify_uuid = ANY(${uuids}) AND s.user_id = (SELECT user_id FROM services WHERE id = ${deployment.service_id})
  `)).map(async (row) => ({ ...row, image: (await coolify.getManagedDatabase(row.coolify_uuid).catch(() => null))?.image }))),
  setRuntime: (userId, id, value, workloadId) => withUser(userId, (tx) => tx`
    UPDATE deployments
    SET runtime = ${value}, engine_workload_id = COALESCE(${workloadId}, engine_workload_id), updated_at = NOW()
    WHERE id = ${id}
  `),
});
/** Yönetici elle geçişi (POST /admin/deployments/:id/runtime): hazırlık denetimi + iş yükü kurulumu + bayrak; trafik TAŞINMAZ (runtime-switch.js). */
export const switchDeploymentRuntime = (ownerId, deploymentId, { runtime: target, confirm, volumesCopied }) =>
  switchRuntime({ ownerId, deploymentId, runtime: target, confirm, volumesCopied }, runtimeDeps);
/** Tüm projelerin motora geçiş hazırlığı (GET /admin/runtime-readiness); `list` {id, name, user_id} satırlarını verir. */
export const deploymentReadinessReport = (list) => makeReadinessReport({ list, deps: runtimeDeps });

/** ENGINE satırı: durum motorun iş yükü + son sürümlerinden gelir; Coolify'a HİÇ dokunulmaz (bkz. mapEngineStatus). */
async function syncEngineStatus(userId, deployment) {
  const { workload, releases } = await runtime.status(deployment);
  // Bitmiş derlemeler motor kendi kopyasını atmadan önce arşive (beklenmez, hata fırlatmaz).
  void captureTerminalBuilds(deployment, rawBuildsFrom(releases));
  if (mustNotRun(deployment) && Number(workload?.replicas) > 0) {
    await releaseBuildSlot(userId, deployment.id);
    await runtime.stopWorkload(deployment);
    return setStatus(userId, deployment.id, "STOPPED", { preserveAttempt: true, lastError: deployment.last_error });
  }
  const mapped = mapEngineStatus({ workload, releases });
  if (!mapped) return findDeployment(userId, deployment.id);
  if (!["QUEUED", "BUILDING", "STARTING"].includes(mapped.status)) await releaseBuildSlot(userId, deployment.id);
  const { status, ...extra } = mapped;
  return setStatus(userId, deployment.id, status, { ...extra, preserveAttempt: true });
}

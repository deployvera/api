import "./instrument.js";
import { existsSync } from "node:fs";
import { plainRuleName } from "./lib/risk-severity.js";
import { normalizeMailLang } from "./lib/mail-language.js";
import { workspaceBody, workspaceTarget, authorizeWorkspace, checkWorkspaceTicket, workspaceAction, WorkspaceError } from "./lib/container-workspace.js";
import { shouldMailAdmin } from "./lib/admin-mail-policy.js";
import { coolifyErrorResponse } from "./lib/coolify-error.js";
import { shouldSendAdminAlert, normalizeAlertServiceId } from "./lib/admin-alert-dedupe.js";
import { reserveAuthMail, recordAuthMailFailure, reserveNewsletterConfirmMail } from "./lib/auth-mail-guard.js";
import { checkEmailDomain } from "./lib/email-domain.js";
import { requireTurnstile } from "./lib/turnstile.js";
import { reportAuthFailure } from "./lib/glitchtip/report.js";
import { attachExpressErrorHandler, flushGlitchtip } from "./lib/glitchtip/sentry.js";
import { createOtpThrottle, ipPrefix, signupIpPrefixLimit, newsletterIpPrefixLimit, freePlanIpPrefixLimit, reserveNewsletterConfirmOnce, sendThrottled } from "./lib/otp-throttle.js";
import { isBulkSignupDomain } from "./lib/email-quality.js";
import { createSubscriptionService, sqlStore, upsertPendingSubscriber, activateRegistrationSubscriber } from "./lib/newsletter-subscription.js";
import {loadContainerUsage} from "./lib/sentinel-metrics.js";
import { resourceMonitorFailure } from "./lib/resource-monitor-error.js";
import {makeBuildResourceUsage} from "./lib/build-resource-usage.js";
import { scheduleCriticalSecurityMail } from "./lib/security-advisories.js";
import { enqueueOnboardingNudge, scheduleOnboardingNudges } from "./lib/onboarding-nudge.js";
import { scheduleFreemiumUpsells } from "./lib/freemium-upsell.js";
import { scheduleTrialEndValueMails } from "./lib/trial-end-value.js";
import { scheduleEmailOutboxRetry } from "./lib/email-outbox-retry.js";
import { scheduleLogArchivePurge } from "./lib/log-archive-retention.js";
import { scheduleWeeklyDigests } from "./lib/weekly-digest.js";
import * as userIpAudit from "./lib/user-ip-audit.js";
import {withUser} from "./lib/db-context.js";
import { checkDbRoleSubjectToRls } from "./lib/db-role-check.js";
import { redactRuntimeLogs } from "./lib/build-log-sanitizer.js";
import { registerLogArchiveRoutes } from "./lib/app-log-archive.js";
import { revokeAllAgentCredentials } from "./lib/agent-credentials-revocation.js";
import { stripInternalDeploymentFields, ownDeploymentsOnly } from "./lib/customer-deployment-view.js";
import { makeAssistantTokenStore, makeRequireAssistantToken } from "./lib/assistant-tokens.js";
import { makeAssistantTokenRouter } from "./lib/assistant-token-routes.js";
import { makeAssistantApi } from "./lib/assistant-api.js";
import { assistantData, platformData } from "./lib/assistant-data.js";
import { loadVeyraConfig, VEYRA_TIMEOUT_MS } from "./lib/veyra-config.js";
import { makeVeyraAskRouter, buildVeyraLimiters } from "./lib/veyra-ask.js";
import { makeInternalTokenProvider } from "./lib/veyra-internal-token.js";
import { makeStreamGate } from "./lib/veyra-stream-gate.js";
import {makeSharedServiceMiddleware,makeTokenResourceGuard,resourceUserId,patSeesSharedServices} from "./lib/shared-service-context.js";
import {SHARE_ROLES,shareCapabilities} from "./lib/deployment-share-policy.js";
import {readMeasurementConsent,saveMeasurementConsent,validMeasurementChoice} from "./lib/measurement-consent.js";
import {makePreviewAuth, PreviewAuthError} from "./lib/preview-auth.js";
import {makePublicPorts} from "./lib/public-ports.js";
import {makeClientIpMode} from "./lib/client-ip-mode.js";
import { applicationView, applyClientIpMode, applyPreviewAuth, isEngine } from "./lib/runtime.js";
import {makeDeploymentStorage} from "./lib/deployment-storage.js";
import * as newsletter from "./lib/newsletter.js";
import { normalizeEmail as normalizeNewsletterEmail, verifyUnsubscribeToken } from "./lib/newsletter-content.js";
import { readLegalAcceptance, recordLegalAcceptance } from "./lib/legal-acceptance.js";
import { customerResourceUsage } from "./lib/resource-usage.js";
import { awardUserMilestone } from "./lib/user-milestone.js";
import { createReportCache } from "./lib/report-cache.js";
import { createReportCacheStore } from "./lib/report-cache-store.js";
import { createReportWarmup } from "./lib/report-warmup.js";
import { scheduleSuspendedAccountPurge } from "./lib/suspended-account-purge.js";
import { compassSession } from './lib/compass-session.js';
import express from "express";
import { installGracefulShutdown } from "./lib/graceful-shutdown.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cloneOperation } from "./lib/gitea-clone-auth.js";
import * as zipUploads from "./lib/zip-upload.js";
import { ZipError } from "./lib/zip-archive.js";
import { acquireLock } from "./lib/redis-lock.js";
import { isTransientError as isTransientGiteaError } from "./lib/gitea-upstream.js";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import http from "http";
import sql from "./config/db.js";
import { createOauthPublicRouter, createAgentOAuthSessionRouter } from "./lib/agent-oauth-routes.js";
import { requireApproval, createApprovalsRouter } from "./lib/agent-approvals-routes.js";
import { createAgentProjectGuards } from "./lib/agent-project-routes.js";
import { publicRepositories, publicServiceRow } from "./lib/agent-project-tools.js";
import { patStore, listActiveTokens, createToken, revokeToken } from "./lib/pat-store.js";
import {
  agentTokensEnabled, isPatCandidate, validateCreateInput, publicAccessToken, stripEnvValues, stripDatabaseSecrets,
} from "./lib/personal-access-tokens.js";
import emailFeedbackStore from "./lib/email-feedback-store.js";
import { createSesFeedbackRouter } from "./lib/ses-feedback-route.js";
import redisClient from "./config/redis.js";
import { paymentGuard, onPaymentFailed, onSignup, freePlanGuard } from "./lib/abuse-signals/wiring.js";
import { Router } from "express";
import { reqBody } from "./middlewares/auth.js";
import { parseUiFeedback } from "./lib/ui-feedback.js";
import {
  encrypt,
  decrypt,
  isValidTurkishNationalId,
  phoneIndex,
  nationalIdIndex,
  normalizePhone,
} from "./config/crypto.js";
import {
  issueToken,
  issueSuspendedSupportToken,
  verifySuspendedSupportToken,
  requireAuth,
  setAccessTokenRevocationLookup,
  setAgentAccountBlockLookup,
  setUserActivityTouch,
  setPatStore,
} from "./lib/session.js";
import {
  isAccessTokenRevoked,
  revokeAccessToken,
  revokeAllAccessTokensForUser,
} from "./lib/access-token-revocation.js";
import {
  startSession,
  rotateSession,
  endSession,
  revokeAllSessions,
  listSessions,
  revokeSessionById,
  activeSessionUser,
  legacyCookieSessionAcceptable,
  deviceInfoFrom,
  REFRESH_OUTCOME,
} from "./lib/refresh-tokens.js";
import {
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshCookie,
} from "./lib/cookies.js";

import { runExclusiveTick } from "./lib/tick-lock.js";
import { scanLiveDeploymentRisks } from "./lib/deployment-risk-monitor.js";
import { containDeploymentRisk } from "./lib/deployment-risk-containment.js";
import { rateLimit, clientIp, ipAndEmail, normalizedEmail, bodyToken } from "./lib/rate-limit.js";
import { tarpit } from "./lib/auth-tarpit.js";
import { isLocalDevelopmentOrigin, shouldRejectBrowserOrigin } from "./lib/origin-policy.js";
import {
  parseTailnetConfig, tailnetGate, tailnetRequestListener, adminTailnetOnly, TAILNET_REQUEST, TAILNET_AUTH_METHOD,
  TAILNET_SESSION_TTL_SECONDS, isTailnetSession,
} from "./lib/tailnet-auth.js";
import { credentialProof, credentialIsCurrent } from "./lib/login-challenge.js";
import { userActivityMiddleware } from "./lib/activity.js";
import { lookupIpGeo, recordUserSignupGeo, recordVisitorPageView, trafficTelemetryMiddleware } from "./lib/geo-ip.js";
import { logLogin, listLoginEvents } from "./lib/login-events.js";
import { captureAttribution, recordMarketingEvent } from "./lib/marketing.js";
import { ProductJourneyError, pruneProductJourney, recordRegistrationFeedback, recordJourneyEvent, recordServerJourney } from "./lib/product-journey.js";
import { syncPaddleAll } from "./lib/paddle-transactions.js";
import { createErrorTrackingRuntime, createErrorTrackingRouter, createAlertHandler, createAlertLimiter, notifyNewIssues, ALERT_POLL_INTERVAL_MS, ALERT_JSON_OPTIONS, alertParseErrorHandler } from "./lib/error-tracking/index.js";
import { sendErrorTrackingAlertMail, sendTicketReplyMail, sendAdminTicketEscalationMail } from "./lib/mailer.js";
import { loadSupportAutoReplyConfig } from "./lib/support-auto-reply/config.js";
import { createSupportAutoReply } from "./lib/support-auto-reply/service.js";
import { callTriageModel } from "./lib/support-auto-reply/model.js";
import { acceptRetentionOffer, retentionOfferFor, RetentionOfferError } from "./lib/retention-offer.js";
import { cancelPaddleSubscriptionForService } from "./lib/service-cancel.js";
import {BehaviorError,behaviorEnabled} from "./lib/visitor-behavior.js";
import { recordBehaviorBatch, pruneBehaviorEvents } from "./lib/visitor-behavior-db.js";
import { growthReport } from "./lib/analytics-growth.js";
import { runBillingCycle } from "./lib/billing-cron.js";
import { notifyInvoiceEvent, notifyOwnerPaymentProblem } from "./lib/billing-notices.js";
import { sendOtpMail, sendNewsletterConfirmMail, sendReferralJoinedMail, sendAdminReviewSubmittedMail, sendAdminVerifiedUserMail, sendAdminTrialStartedMail, sendLoginAlertMail, sendAgentAccessGrantedMail, sendPublicContactMail, sendAdminOperationalErrorMail, verifyConnection, isConfigured as mailConfigured, isRecipientSuppressed } from "./lib/mailer.js";
import { requestReset, completeReset, changePassword, forceSetPassword, createChangeChallenge, consumeChangeChallenge, passwordPolicy, setExpiryPolicy, verifyCurrentPassword, PASSWORD_MAX_AGE_DAYS, PASSWORD_HARD_MAX_AGE_DAYS, ResetError } from "./lib/password-reset.js";
import { MIN_LENGTH, minLengthForUser } from "./lib/password-policy.js";
import { internalMode, internalAllowedEmailDomain, isInternalEmail, internalBrandName, internalBrandResponseMiddleware, internalVeyraBlockMiddleware, internalSignupLock } from "./lib/internal-mode.js";
import * as coolifyClient from "./lib/coolify.js";
import { makeAccessGate, stopExpiredInternalAccounts } from "./lib/internal-accounts.js";
import { makeBridgeItemOwners } from "./lib/bridge-item-owners.js";
import { createEngineOwnerMiddlewares } from "./lib/engine-owner-lookup.js";
import { createEngineTrafficMiddlewares } from "./lib/engine-traffic.js";
import { createAdminActionToken, createEngineAdminActionMiddlewares, createResourceResolver } from "./lib/engine-admin-actions.js";
import { listPm2Processes, pm2ErrorResponse } from "./lib/pm2-proxy.js";
import { scheduleAccessPoller, sqlAccessStore } from "./lib/access-poller.js";
import { internalScrubCommercialMiddleware, isInternalBlockedApiPath, signupProfileProblem, suspendedAppealProblem } from "./lib/panel-parity.js";
import { netgsmConfigured, sendNetgsmOtp } from "./lib/netgsm.js";
import * as admin from "./lib/admin.js";
import * as adminPush from "./lib/admin-push.js";
import * as mfa from "./lib/mfa.js";
import {
  listPlans,
  findPlan,
  listServices,
  createFreeService,
  findService,
  createService,
  createInternalProject,
  founderOfferStatus,
  cancelService,
  renameService,
  terminateService,
  listDeployments,
  OrderError,
} from "./lib/services.js";
import {
  invoiceForService,
  listInvoices,
  findInvoice,
  startIyzicoPayment,
  completeIyzicoCheckout,
  notifyInvoice,
  InvoiceError,
} from "./lib/invoices.js";
import { invoiceDetailHandler, invoiceListHandler } from "./lib/invoice-routes.js";
import { IyzicoError, verifyWebhookSignature } from "./lib/iyzico.js";
import {
  createPaddlePortalUrl,
  getPaddleClientConfig,
  getPaddleFounderOffer,
  notifyPaddlePaymentCompleted,
  PaddleError,
  PaddleWebhookAuthError,
  preparePaddleCheckout,
  prepareSetupCheckout,
  processPaddleWebhook,
} from "./lib/paddle-billing.js";
import { DomainRegistrationError, RegistrarError, registrarOverview, searchDomains, listDomainRegistrations, createDomainRegistration } from "./lib/domain-registrations.js";
import {
  AccountDomainError,
  listAccountDomains,
  createAccountDomain,
  verifyAccountDomain,
  setAccountDomainAutoAssign,
  setAccountDomainBaseLabel,
  deleteAccountDomain,
  assignAccountSubdomain,
  autoAssignAccountSubdomain,
  AUTO_ASSIGN_TIMEOUT_MS,
} from "./lib/account-domains.js";
import { applyAutoSetup, checkTarget, lookupDnsProvider, startDomainConnect } from "./lib/dns-auto-setup.js";
import { DnsProviderError } from "./lib/dns-providers.js";
import { CustomDomainError } from "./lib/custom-domains.js";
import * as coolifyApi from "./lib/coolify.js";
import { rollbackOptionsForPanel } from "./lib/rollback-target.js";
import { makePublicExposureAdminOnly } from "./lib/internal-public-exposure.js";
import {
  claimIdempotencyRequest,
  completeIdempotencyRequest,
  IdempotencyError,
} from "./lib/idempotency.js";
import { createDeployment, deployGitHubPush, deployGiteaPush, recoverMissedGitHubPushes, disableNativeManagedAutoDeploy, reauthorizeLegacyGitHubDeployments, findDeployment, updateDeployment, moveDeployment, deploy as runDeploy, queuePushBuild, markFirstBuildNotStarted, setAutoDeploy, getRuntimeDiagnosis, internalGiteaConnectorAllowed, setCustomDomain, listCustomDomainConnections, checkCustomDomainConnection, setDeploymentExposure, assertServiceOperable, getDeploymentBuildSettings, setDependencyPatch, updateDeploymentBuildSettings, prepareCustomDomainVerification, removeCustomDomain, control as controlDeployment, coalescedStatusSync, syncDeployments, removeDeployment, logs as deploymentLogs, syncAllDeployments, reconcileAllDeploymentResources, listBuilds, listRollbackOptions, rollbackBuild, listRepositoryCommits, deploymentCommitStatus, listRepositoryBranches, deployRepositoryCommit, getBuild, cancelBuild, listEnv, applyRuntimeEnvironment, setEnvBulk, setEnvVar, removeEnvVar, stopAllForService, stopAllForAccount, reconcileDeploymentDrift, DeployError } from "./lib/deployments.js";
import { getDeploymentSecurity } from "./lib/image-scan.js";
import { projectBackups, projectBackupTargets } from "./lib/project-backups-service.js";
import { ProjectBackupError } from "./lib/project-backups.js";
import { startFirstBuild } from "./lib/first-build.js";
import { isWindowIntent } from "./lib/account-reauth-window.js";
import { unlockAfterAccountReauth } from "./lib/account-reauth-unlock.js";
import { sweepSuspendedAccountResources } from "./lib/suspended-resource-sweeper.js";
import { inspectRepository, repositoryBranches } from "./lib/repository-inspection.js";
import { composeDeploymentsEnabled, ComposeRejectedError } from "./lib/compose-guard.js";
import { COMPOSE_LIMITS } from "./lib/compose-validator.js";
import { BASE_DOMAIN as coolifyBaseDomain, restartApplication as coolifyRestartApplication, isConfigured as coolifyConfigured, isGitHubConfigured as coolifyGitHubConfigured, listApplicationDeployments, triggerDeploy as triggerCoolifyDeploy, deleteProject as deleteCoolifyProject, setRiskContainmentHandler as setCoolifyRiskContainmentHandler } from "./lib/coolify.js";
import { removeServiceProject } from "./lib/service-project-cleanup.js";
import * as github from "./lib/github.js";
import * as gitlab from "./lib/gitlab.js";
import * as giteaOAuth from "./lib/gitea-oauth.js";
import {
  acceptBundle as acceptConnectorBundle,
  authenticateUpload as authenticateConnectorUpload,
  ConnectorPilotError,
  enroll as enrollConnector,
  mirrorAsset as connectorMirrorAsset,
  setConnectorOwnerBlockLookup,
} from "./lib/connector-pilot.js";
import {
  configuredInfrastructureTargetsForPush,
  pushChangedFiles,
  configuredInfrastructureTargets,
  deploymentHistoryContainsCommit,
  pushCoordinates,
  verifyGitHubWebhookSignature,
} from "./lib/github-deploy-webhook.js";
import { giteaPushCoordinates, verifyGiteaWebhookSignature } from "./lib/gitea-deploy-webhook.js";
import { createGiteaRelayHandler } from "./lib/gitea-webhook-relay.js";
import {
  assertPurchaseProfileComplete,
  getBillingProfile,
  getProfile,
  updateProfile,
  ProfileError,
} from "./lib/profile.js";
import { listTickets, findTicket, markTicketSeen, createTicket, addCustomerReply, adminListTickets, addCustomerAttachment, findCustomerAttachment, TicketError } from "./lib/tickets.js";
import { FeedbackError, submitMcpFeedback } from "./lib/mcp-feedback.js";
import {
  scanTicketAttachment,
  validateTicketAttachment,
  TicketAttachmentError,
} from "./lib/ticket-attachments.js";
import {
  createTrialService,
  hasClaimedTrial,
  trialRiskContext,
  isDisposableEmail,
  TrialError,
} from "./lib/trial.js";
import { isPracticalEmailAddress, normalizeEmailAddress } from "./lib/email-address.js";
import { listConnectionsForUser, issueSession as issueDatabaseSession, DatabaseConnectionError } from "./lib/database-connections.js";
import {
  listManagedDatabases,
  managedDatabaseLogs,
  listAllManagedDatabases,
  createManagedDatabase,
  managedDatabaseConnection,
  browseManagedMongoDatabase,
  issueManagedDatabaseSession,
  issueManagedMongoSession,
  issueManagedRedisSession,
  controlManagedDatabase,
  removeManagedDatabase,
  removeAllManagedDatabasesForService,
  stopAllManagedDatabasesForService,
  ManagedDatabaseError,
  managedDatabaseBackups,
  enableManagedDatabaseBackup,
  runManagedDatabaseBackupNow,
  requestManagedDatabaseRestore,
  restoreManagedDatabaseFromBackup,
  managedDatabaseRestoreStatus,
  reconcileManagedDatabaseBackups,
  dumpManagedDatabase,
  restoreManagedDatabase,
} from "./lib/managed-databases.js";
import { linkManagedDatabase, managedDatabaseLinks, unlinkManagedDatabase } from "./lib/managed-database-links.js";
import { databaseAdminBase } from "./lib/db-admin-url.js";
import { databaseSessionTool } from "./lib/managed-database.js";

dotenv.config();

// Çıkışta erişim tokenını da anında kapatan Redis denetimi. Bağımlılık
// burada bağlanır ki `session.js` tek başına kripto testlerinde kullanılabilsin.
// Örnek Workspace: süresi dolmuş / devre dışı geçici hesapların erişim jetonları da anında reddedilir
// (kısa Redis önbelleği; yanıt kodu SESSION_REVOKED, yenileme ise ACCOUNT_EXPIRED/ACCOUNT_DISABLED döner).
const internalAccountGate = makeAccessGate({ sql, redis: redisClient });
setAccessTokenRevocationLookup(async (payload) => {
  if (await isAccessTokenRevoked(payload)) return true;
  return internalMode() ? Boolean(await internalAccountGate.blockedReason(payload.sub)) : false;
});
setAgentAccountBlockLookup(async (userId) => (internalMode() ? internalAccountGate.blockedReason(userId) : null));
setConnectorOwnerBlockLookup(async (userId) => (internalMode() ? internalAccountGate.blockedReason(userId) : null));
setUserActivityTouch((userId) => sql`SELECT auth_touch_user_activity(${userId}::uuid)`);
setPatStore(patStore);
setCoolifyRiskContainmentHandler(containDeploymentRisk);

const app = express();
// Yönlendirme büyük/küçük harfe duyarlı: `/api/Deployments/...` gibi biçimler paylaşım katmanını
// atlatamaz (panel yalnız küçük harfli yolları çağırır).
app.set("case sensitive routing", true);

// İstemci IP'si yalnızca gerçekten önümüzde duran vekil sayısı kadar
// X-Forwarded-For halkasından okunur. Aksi hâlde saldırgan başlığı kendi
// yazarak giriş/OTP hız sınırını aşabilir.
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (Number.isInteger(trustProxyHops) && trustProxyHops > 0) {
  app.set("trust proxy", trustProxyHops);
}
app.disable("x-powered-by");

// Tailnet girişi (bkz. lib/tailnet-auth.js): genel dinleyicide tailnet başlıkları silinir;
// tailnet dinleyicisinde vekil sırrı ve eşlenen Tailscale kimliği denetlenir.
const tailnetConfig = parseTailnetConfig();
if (!tailnetConfig.enabled && process.env.TAILNET_LOGIN_ENABLED === "true") {
  console.error(`[tailnet] giriş kapalı: ${tailnetConfig.reason}`);
}
app.use(tailnetGate(tailnetConfig));

// API yanıtları çalıştırılabilir belge değildir ve kişisel veri taşıyabilir:
// tarayıcı güvenlik sınırlarını sıkılaştır, paylaşımlı önbelleğe yazılmasını
// engelle. HSTS yalnız HTTPS'te tarayıcı tarafından uygulanır.
app.use((req, res, next) => {
  res.set({
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  if (process.env.NODE_ENV === "production") {
    res.set("Strict-Transport-Security", "max-age=31536000");
  }
  next();
});

// Eski uçların bir kısmı hata nesnesini `error`/`stack` alanına ekliyor.
// Üretim yanıtında PostgreSQL/Coolify/Redis ayrıntısı istemciye çıkmasın;
// ayrıntıyı yalnız sunucu günlüğünde tut ve 5xx metnini tek, zararsız
// biçime indir.
//
// TEK sarmalayıcı: aynı işi yapan iki ayrı res.json sarmalayıcısı zincir-
// lenirse SONRA kaydedilen dıştan çalışır ve `error`/`stack` alanını içteki
// (burada, loglayan) sarmalayıcı hiç görmeden siler — loglama sessizce
// devre dışı kalır. Bu yüzden bu davranış tek bir middleware'de toplanıyor.
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    const detail = body?.error ?? body?.stack;
    if (res.statusCode >= 400 && body && typeof body === "object" && !Array.isArray(body) && detail) {
      console.error(`[api] ${req.method} ${req.originalUrl} (${res.statusCode}):`, detail);
      const { error: _privateError, stack: _stack, ...safe } = body;
      if (res.statusCode >= 500) {
        return sendJson({
          ...safe,
          status: "Internal server error",
          code: safe.code || "INTERNAL_ERROR",
        });
      }
      return sendJson(safe);
    }
    return sendJson(body);
  };
  next();
});

// OAuth AS kök uçları (AGENT_OAUTH_ENABLED): kimlik bilgisiz genel CORS kullanır, bu yüzden çerezli CORS
// politikasından önce bağlanır.
app.use(createOauthPublicRouter({ rateLimit, clientIp }));

/**
 * CORS.
 *
 * Burada dikkatli olmak şart: yanıt `Access-Control-Allow-Credentials: true`
 * taşıyor, yani tarayıcı bu adrese çerezleri gönderiyor. Gelen `Origin`
 * başlığını körü körüne yansıtmak, herhangi bir kötü niyetli sitenin
 * kullanıcının oturumuyla API'ye istek atıp yanıtı okuyabilmesi demek olurdu.
 * Bu yüzden yalnızca izin listesindeki adresler yansıtılıyor.
 */
const CORS_ORIGINS = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",")
  .map((value) => value.trim().replace(/\/+$/, ""))
  .filter(Boolean);

/**
 * Geliştirmede panele telefondan ya da Tailscale üzerinden bakmak için
 * her cihazın adresini elle listeye eklemek zahmetli. Bu anahtar açıkken
 * ÖZEL ağ adresleri de kabul ediliyor: 10.x, 192.168.x, 172.16–31.x,
 * Tailscale'in kullandığı 100.64–127.x ve localhost.
 *
 * Genel internetteki bir site bu aralıktan bir Origin taşıyamaz — sayfanın
 * o adresten sunulmuş olması gerekir — dolayısıyla saldırgan bir siteye
 * kapı açmıyor. Yine de üretimde kapalı olmalı.
 */
const ALLOW_PRIVATE = process.env.CORS_ALLOW_PRIVATE === "true";

const PRIVATE_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[::1\])$/;

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (CORS_ORIGINS.includes(origin)) return true;
  if (isLocalDevelopmentOrigin(origin)) return true;
  if (!ALLOW_PRIVATE) return false;

  try {
    return PRIVATE_HOST.test(new URL(origin).hostname);
  } catch {
    return false;
  }
}

const UNSAFE_TAILNET_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

app.use((req, res, next) => {
  const origin = req.headers.origin;

  // CORS yalnız yanıtın okunmasını engeller; isteğin sunucuda çalışmasını
  // engellemez. Özellikle müşteri kodu `*.apps.deployvera.com` üzerinde
  // çalıştığı için SameSite=Lax de tek başına CSRF koruması değildir.
  // Ödeme sağlayıcısının tarayıcı POST dönüşü tek dar istisnadır.
  // Tailnet dinleyicisi: kimlik ortam bilgisi (tailscaled her isteğe ekler); başka hiçbir kaynak
  // (localhost, genel site) yanıtı okuyamasın ve durum değiştiren istek Origin'siz geçmesin.
  const tailnet = req[TAILNET_REQUEST] === true;
  const allowed = tailnet ? origin === tailnetConfig.origin : isAllowedOrigin(origin);
  if (tailnet && !origin && UNSAFE_TAILNET_METHODS.has(req.method)) {
    return res.status(403).json({ status: "Origin not allowed", code: "ORIGIN_NOT_ALLOWED" });
  }
  if (shouldRejectBrowserOrigin({
    origin,
    method: req.method,
    path: req.path,
    allowed,
  })) {
    return res.status(403).json({ status: "Origin not allowed", code: "ORIGIN_NOT_ALLOWED" });
  }

  if (allowed) {
    res.header("Access-Control-Allow-Origin", origin);
    // Vekiller yanıtı adrese göre ayrı önbelleklesin.
    res.header("Vary", "Origin");
    res.header("Access-Control-Allow-Credentials", "true");
  }

  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.header(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Admin-Unlock, X-Admin-Reauth, X-Account-Reauth, Idempotency-Key, X-Upload-Filename",
  );

  if (req.method === "OPTIONS") {
    // Tarayıcı preflight sonucunu 10 dk önbelleğe alsın; her istekte ikinci tur gerekmesin.
    res.header("Access-Control-Max-Age", "600");
    return res.sendStatus(204);
  }

  return next();
});
// GitHub HMAC doğrulaması, JSON ayrıştırma gövdeyi değiştirmeden önce ham
// byte dizisini görmelidir. Bu tek endpoint dışında genel JSON limiti geçerli.
app.use("/api/webhooks/github/deploy", express.raw({ type: "application/json", limit: "1mb" }));
app.use("/api/webhooks/gitlab/deploy", express.raw({ type: "application/json", limit: "1mb" }));
app.use("/api/webhooks/gitea/deploy", express.raw({ type: "application/json", limit: "1mb" }));
app.use("/api/webhooks/gitea/relay", express.raw({ type: "*/*", limit: "1mb" }));
app.use("/api/payments/paddle/webhook", express.raw({ type: "application/json", limit: "1mb" }));

// Git smart HTTP: read-only, repository-scoped credentials; PAT stays in the API.
const giteaCloneLimiter = rateLimit({ name: "gitea-clone", max: 300, windowSeconds: 60, keyFrom: clientIp });
app.all("/api/gitea/git/:userId/:repositoryId/*operation", giteaCloneLimiter,
  express.raw({ type: "application/x-git-upload-pack-request", limit: "2mb" }), async (req, res) => {
    const operation = req.params.operation.join("/");
    if (!cloneOperation(req.method, operation, req.query.service)
      || !/^[0-9a-f-]{36}$/i.test(req.params.userId) || !/^[1-9][0-9]*$/.test(req.params.repositoryId)) return res.sendStatus(404);
    if (!req.get("Authorization")) return res.set("WWW-Authenticate", `Basic realm="${internalMode() ? internalBrandName() : "DeployVera"} Git"`).sendStatus(401);
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 300_000);
    res.on("close", () => abort.abort());
    const startedAt = Date.now();
    // Geçici Gitea/ağ hatası: Coolify/git istemcisi kimlik hatası sanmasın, 30 sn sonra yeniden denesin.
    const unavailable = (body = "GITEA_UNAVAILABLE: Git server is temporarily unreachable; retry shortly.") =>
      res.set("Retry-After", "30").status(503).type("text/plain").send(body);
    try {
      if (!giteaOAuth.isConfigured()) return res.sendStatus(503);
      const upstream = await giteaOAuth.cloneRepository(req.params.userId, req.params.repositoryId, req.get("Authorization"), operation,
        { method: req.method, body: req.body, signal: abort.signal, protocol: req.get("Git-Protocol") });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        if ([502, 503, 504].includes(upstream.status)) return unavailable();
        return res.sendStatus(upstream.status === 401 ? 403 : upstream.status);
      }
      const type = upstream.headers.get("content-type") || "";
      if (!type.startsWith("application/x-git-upload-pack-")) { await upstream.body?.cancel(); return res.sendStatus(502); }
      res.set({ "Content-Type": type, "Cache-Control": "no-store" });
      await pipeline(Readable.fromWeb(upstream.body), res);
    } catch (error) {
      if (!res.headersSent) {
        const reconnect = ["GITEA_RECONNECT_REQUIRED", "GITEA_NOT_CONNECTED"].includes(error?.code);
        if (isTransientGiteaError(error)) unavailable();
        else res.status(error instanceof giteaOAuth.GiteaOAuthError ? 403 : 502).type("text/plain").send(
          reconnect ? `GITEA_RECONNECT_REQUIRED: Reconnect your Gitea account in ${internalMode() ? internalBrandName() : "DeployVera"} and retry the deployment.` : "Git repository access failed.",
        );
      }
      else res.destroy();
    } finally {
      clearTimeout(timeout);
      // Kimlik/token/depo numarası yazılmaz; yalnız aşama, durum ve süre.
      console.log(JSON.stringify({ evt: "gitea_clone", phase: operation === "info/refs" ? "info_refs" : "upload_pack", status: res.statusCode, ms: Date.now() - startedAt }));
    }
  });

// Arşiv yükleme: ZIP, tar, tar.gz (ZIP_UPLOAD_ENABLED, varsayılan KAPALI; biçim ilk baytlardan anlaşılır). Yalnız oturumlu kullanıcı (PAT/OAuth jetonları izin listesinde değildir -> 403);
// kullanıcı başına saatlik sınır + tek eşzamanlı yükleme, süreç başına en çok 3 eşzamanlı işleme. İçerik günlüğe yazılmaz.
const zipUploadLimiter = rateLimit({
  name: "zip-upload", max: (req) => req.user?.role === "admin" ? 30 : 10, windowSeconds: 3600, keyFrom: (req) => req.user.id,
});
const ZIP_CONTENT_TYPES = [
  "application/zip", "application/x-zip-compressed", "application/octet-stream",
  "application/gzip", "application/x-gzip", "application/x-tar", "application/x-compressed-tar", "application/x-gtar",
];
const ZIP_MAX_CONCURRENT = 3;
let zipInFlight = 0;
function zipErrorResponse(res, error) {
  if (error instanceof ZipError) {
    return res.status(error.status).json({
      status: zipUploads.zipMessage(error.code), code: error.code, ...(error.rule ? { rule: error.rule } : {}),
    });
  }
  console.error("[zip-upload] beklenmeyen hata:", String(error?.code || error?.name || "ERROR").slice(0, 60));
  return res.status(500).json({ status: zipUploads.zipMessage("ZIP_UPLOAD_FAILED"), code: "ZIP_UPLOAD_FAILED" });
}
async function zipUploadGate(req, res, next) {
  if (req.pat) return res.status(403).json({ status: "Not allowed for tokens", code: "PAT_ROUTE_NOT_ALLOWED" });
  if (!zipUploads.isEnabled()) return zipErrorResponse(res, new ZipError("ZIP_UPLOAD_DISABLED", 404));
  req.zipPaid = await zipUploads.hasPaidTier(req.user);
  let lock;
  try { lock = await acquireLock(redisClient, `zip-upload:${req.user.id}`, { ttlMs: 180_000 }); }
  catch { return zipErrorResponse(res, new ZipError("ZIP_STORAGE_FULL", 503)); }
  if (!lock) return zipErrorResponse(res, new ZipError("ZIP_UPLOAD_BUSY", 429));
  // Sınır denetimi ve sayaç artışı aynı senkron adımda (await araya girmez): eşzamanlı istekler 3'ü aşamaz.
  if (zipInFlight >= ZIP_MAX_CONCURRENT) { void lock.release(); return zipErrorResponse(res, new ZipError("ZIP_STORAGE_FULL", 503)); }
  zipInFlight += 1;
  res.once("close", () => { zipInFlight -= 1; void lock.release(); });
  return next();
}
const zipRawBody = (req, res, next) => express.raw({ type: ZIP_CONTENT_TYPES, limit: zipUploads.zipUploadLimits(process.env, { paid: req.zipPaid }).maxArchiveBytes })(req, res, (error) => {
  if (error) return zipErrorResponse(res, new ZipError(error.type === "entity.too.large" ? "ZIP_TOO_LARGE" : "ZIP_INVALID", error.type === "entity.too.large" ? 413 : 400));
  return next();
});
app.post("/api/deployments/zip-uploads", requireAuth, requirePrivilegedAccountUnlock, zipUploadLimiter, zipUploadGate, zipRawBody, async (req, res) => {
  const startedAt = Date.now();
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new ZipError("ZIP_INVALID", 400);
    const upload = await zipUploads.createUpload(req.user.id, req.body, { paid: req.zipPaid });
    console.log(JSON.stringify({ evt: "zip_upload", status: 201, files: upload.fileCount, bytes: upload.uploadBytes, ms: Date.now() - startedAt }));
    return res.status(201).json({ status: "ZIP uploaded", upload });
  } catch (error) {
    console.log(JSON.stringify({ evt: "zip_upload", status: error instanceof ZipError ? error.status : 500, code: error?.code, ms: Date.now() - startedAt }));
    return zipErrorResponse(res, error);
  }
});

// ZIP deposu: Coolify'ın klonladığı salt-okunur smart-HTTP uç noktası (Basic parola = sunucu anahtarından türetilen HMAC).
// Yalnız git-upload-pack; yazma (receive-pack) ve dizin listesi yoktur. Özellik bayrağından bağımsızdır: var olan projeler yeniden derlenebilsin.
const zipCloneLimiter = rateLimit({ name: "zip-clone", max: 300, windowSeconds: 60, keyFrom: clientIp });
app.all("/api/zip-source/git/:uploadId/*operation", zipCloneLimiter,
  express.raw({ type: "application/x-git-upload-pack-request", limit: "2mb" }),
  (req, res) => zipUploads.serveClone(req, res, { isOperationAllowed: cloneOperation, realm: internalMode() ? internalBrandName() : "DeployVera" }));

// SNS uses text/plain JSON by default. Keep this signed provider route ahead
// of the normal 64 KB JSON parser; no browser/session authentication is used.
app.use("/api/webhooks/ses",
  rateLimit({ name: "ses-feedback", max: 300, windowSeconds: 60, keyFrom: clientIp }),
  createSesFeedbackRouter({ topicArn: process.env.SES_FEEDBACK_TOPIC_ARN, store: emailFeedbackStore }),
);

// Hata takibi (GlitchTip) uyarı webhook'u: oturum yok, yol içindeki gizli bileşenle doğrulanır; yanıt her zaman 200 (yanlış token 404).
// Hem kök hem /api altında bağlanır; gövde, başlık ve e-posta adresi loglanmaz.
const errorTracking = createErrorTrackingRuntime({ sql });
// Webhook yolu yalnız uyumluluk için durur; üretimde GlitchTip API'ye ulaşamadığından uyarılar yoklamayla gider (scheduleErrorTrackingAlertPoll).
const errorTrackingAlertLimiter = createAlertLimiter({ redis: redisClient });
{
  const alertHandler = createAlertHandler({
    config: errorTracking.config,
    store: errorTracking.store,
    limiter: errorTrackingAlertLimiter,
    send: sendErrorTrackingAlertMail,
  });
  const alertParsers = [
    rateLimit({ name: "glitchtip-alert", max: 600, windowSeconds: 60, keyFrom: clientIp }),
    express.json(ALERT_JSON_OPTIONS),
    alertParseErrorHandler,
  ];
  app.post("/internal/glitchtip-alerts/:token", ...alertParsers, alertHandler);
  app.post("/api/internal/glitchtip-alerts/:token", ...alertParsers, alertHandler);
}

// Motor yönetim arayüzü: Coolify uuid -> DeployVera sahibi. Ana makine loopback'inden, Traefik'siz çağrılır;
// ENGINE_OWNER_LOOKUP_TOKEN (>=32) yoksa, Traefik başlıkları varsa ya da belirteç yanlışsa 404 (bkz. lib/engine-owner-lookup.js).
app.post("/internal/engine/owners", ...createEngineOwnerMiddlewares({
  query: (uuids) => sql`SELECT * FROM engine_owner_lookup(${uuids}::text[])`,
  rateLimiter: rateLimit({ name: "engine-owners", max: 60, windowSeconds: 60, keyFrom: () => "engine" }),
  json: express.json({ limit: "64kb" }),
}));

// Aynı kapı (ENGINE_OWNER_LOOKUP_TOKEN, Traefik başlığı 404, 60/dk): uuid başına uç trafiği özeti (bkz. lib/engine-traffic.js).
app.post("/internal/engine/traffic", ...createEngineTrafficMiddlewares({
  query: (uuids, days) => sql`SELECT * FROM engine_traffic_summary(${uuids}::text[], ${days}::integer)`,
  rateLimiter: rateLimit({ name: "engine-traffic", max: 60, windowSeconds: 60, keyFrom: () => "engine" }),
  json: express.json({ limit: "64kb" }),
}));

// Motor yönetim arayüzünün yazma uçları (bkz. lib/engine-admin-actions.js): ayrı belirteç ENGINE_ADMIN_ACTION_TOKEN + yönetici TOTP onayı.
const engineAdmin = createEngineAdminActionMiddlewares({
  getToken: createAdminActionToken(),
  noUnlockUserId: String(process.env.ENGINE_ADMIN_NO_UNLOCK_USER_ID ?? "").trim(),
  json: express.json({ limit: "64kb" }),
  rateLimit,
  redis: redisClient,
  accounts: {
    findByEmail: async (email) => (await sql`SELECT id FROM auth_find_by_email(${email})`)[0],
    role: async (userId) => (await sql`SELECT auth_user_role(${userId}) AS role`)[0]?.role,
  },
  mfa,
  resolveResource: createResourceResolver({ lookupOwners: (uuids) => sql`SELECT * FROM engine_owner_lookup(${uuids}::text[])`, withUser }),
  audit: (req, action, meta) => admin.logAdmin(req, action, meta),
  ops: {
    deploy: runDeploy, control: controlDeployment, setAutoDeploy, findDeployment, updateDeployment,
    listEnv, setEnvVar, removeEnvVar, applyRuntimeEnvironment, rollbackBuild, listRollbackOptions,
  },
});
app.post("/internal/engine/admin/unlock", ...engineAdmin.unlock);
app.post("/internal/engine/admin/actions", ...engineAdmin.actions);

function connectorError(res, error) {
  if (error instanceof ConnectorPilotError) {
    return res.status(error.status).json({ status: error.message, code: error.code });
  }
  console.error("[connector-pilot]", error);
  return res.status(500).json({ status: "Connector işlemi başarısız", code: "CONNECTOR_FAILED" });
}

// Connector pilotu genel router'dan önce kendi dar gövde ayrıştırıcılarını
// kullanır. Böylece normal API'nin 64 KB JSON sınırı büyütülmez.
const connectorEnrollmentLimiter = rateLimit({
  name: "connector-enrollment", max: 10, windowSeconds: 3600, keyFrom: clientIp,
});
const connectorSyncLimiter = rateLimit({
  name: "connector-sync", max: 20, windowSeconds: 3600,
  keyFrom: clientIp,
});
const connectorBundleMb = Math.max(1, Math.min(256, Number(process.env.CONNECTOR_MAX_BUNDLE_MB) || 64));

app.post(
  "/api/connector/enroll",
  connectorEnrollmentLimiter,
  express.json({ limit: "8kb" }),
  async (req, res) => {
    try {
      const connector = await enrollConnector(req.body || {}, clientIp(req));
      res.status(201).json({ status: "Connector enrolled", connector });
    } catch (error) {
      connectorError(res, error);
    }
  },
);

app.post(
  "/api/connector/sync",
  connectorSyncLimiter,
  express.raw({ type: "application/octet-stream", limit: `${connectorBundleMb}mb` }),
  async (req, res) => {
    try {
      const connector = await authenticateConnectorUpload(req.headers, req.body, clientIp(req));
      const sync = await acceptConnectorBundle(connector, req.body, {
        commit: req.headers["x-connector-commit"], ip: clientIp(req),
      });
      res.json({ status: "Connector synchronized", sync });
    } catch (error) {
      connectorError(res, error);
    }
  },
);

// Coolify uzun tokenı HTTP Basic parolası olarak kullanıp salt okunur
// “dumb HTTP” Git aynasını klonlar. Böylece sır URL yoluna/proxy access
// loguna düşmez. Rota dizin listesi veya git config/hook dosyası döndürmez.
app.get(/^\/api\/connector\/git\/repo\.git\/(.+)$/, async (req, res) => {
  try {
    const authorization = String(req.headers.authorization || "");
    let token = "";
    if (authorization.startsWith("Basic ")) {
      const credentials = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const separator = credentials.indexOf(":");
      if (separator > 0 && credentials.slice(0, separator) === "deployvera") {
        token = credentials.slice(separator + 1);
      }
    }
    if (!token) {
      res.set("WWW-Authenticate", `Basic realm="${internalMode() ? internalBrandName() : "DeployVera"} Connector"`);
      throw new ConnectorPilotError("CONNECTOR_CLONE_UNAUTHORIZED", "Ayna kimliği gerekli", 401);
    }
    const asset = await connectorMirrorAsset(token, req.params[0]);
    res.set("Cache-Control", asset.relative === "HEAD" || asset.relative === "info/refs"
      ? "no-cache" : "private, max-age=31536000, immutable");
    if (asset.relative === "info/refs" || asset.relative === "packed-refs" || asset.relative === "HEAD") {
      res.type("text/plain");
    } else {
      res.type("application/octet-stream");
    }
    res.sendFile(asset.file);
  } catch (error) {
    connectorError(res, error);
  }
});
app.use(/^\/api\/deployments\/[^/]+\/workspace$/, requireAuth, express.json({limit:"8mb"}));
app.use(express.json({ limit: "64kb" }));
app.use(userActivityMiddleware);
app.use(trafficTelemetryMiddleware());
// Örnek Workspace: Veyra/asistan yolları yok sayılır (404) ve JSON yanıtlarındaki kullanıcı metinleri markalanır.
app.use(internalVeyraBlockMiddleware);
app.use(internalBrandResponseMiddleware);
// Sunucu/sağlayıcı hata kodlarını (5xx) kullanıcıya yanıt verilirken yöneticiye de gönder. Bildirim
// aynı isteğin hata yanıtından tetiklenir; tekrar deneme zamanlayıcısına bağlı
// değildir ve e-postaya ham sağlayıcı metni/secret eklenmez.
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    // Yalnızca sunucu/sağlayıcı arızaları (5xx) yöneticiye bildirilir; 4xx beklenen sonuçtur (bkz. admin-mail-policy.js).
    if (body && shouldMailAdmin(res.statusCode, body.code)) {
      void notifyAdminApiErrorCode(req, { code: body.code, message: "", note: res.locals?.adminAlertNote }, body.code);
    }
    return sendJson(body);
  };
  next();
});

const router = Router({ caseSensitive: true });
// Yönetim yalnız VPN'den: tek kapı, web ve telefon uygulamasının bütün yönetim rotalarından önce.
router.use(["/admin", "/mobile/admin"], adminTailnetOnly(tailnetConfig));
// Panel-API eşdeğerliği: Internal (iç kurulum) panelinde faturalar ve planlar kapalı (internal-access.ts);
// aynı uçlar doğrudan çağrıda da yokmuş gibi davranır.
// Örnek Workspace: kendi kendine kayıt YOKTUR; hesapları yalnız yönetici açar (geçici şifreyle). Her ortamda,
// hiçbir ortam değişkeniyle açılamaz. Kayıt, OTP doğrulama/yeniden gönderme (kayıt akışı) ve bülten kaydı
// sınırlayıcılardan ve Turnstile'dan ÖNCE 403 SIGNUP_DISABLED döner.
router.use(["/register", "/verify-otp", "/resend-otp", "/newsletter"], internalSignupLock);
router.use((req, res, next) => (internalMode() && isInternalBlockedApiPath(req.path, req.method)
  ? res.status(404).json({ status: "Not found" })
  : next()));
// Internal: fiyat, deneme, indirim ve abonelik alanları yanıtlarda nötrlenir (alan silinmez); panel zaten göstermez.
router.use(internalScrubCommercialMiddleware(internalMode));
// Veyra salt okunur API'si: yalnız asistan jetonu, tarayıcı CORS'u yok (sunucudan sunucuya).
const assistantTokenStore = makeAssistantTokenStore({ sql, withUser });
// Veyra "ask" proxy'si (docs/veyra-ask.md). VEYRA_ENABLED açıkken eksik/hatalı ayar burada, açılışta durdurur.
const veyraConfig = loadVeyraConfig();
// Veyra yönetici özeti için salt okunur kaynaklar (assistant-admin-context.js alan listesiyle süzer).
const adminContextData = {
  counts: () => admin.counts(),
  revenueMonths: (months) => admin.revenueMonths(months),
  listUsers: (limit) => admin.listUsers({ limit, offset: 0, scope: "ALL" }),
  listDeployments: (limit) => admin.listDeployments({ limit, offset: 0 }),
  listTickets: (limit) => adminListTickets({ limit }),
  listInvoices: (limit) => admin.listInvoices({ limit, offset: 0 }),
  // Yönetici paneliyle aynı önbellek: Veyra özeti ~30 sn süren sorguyu her soruda yeniden çalıştırmaz.
  audience: (adminId) => adminReportCache.get("audience:30", () => admin.audienceReport(adminId, 30)).then((entry) => entry.value),
};
app.use("/api/assistant/v1", makeAssistantApi({
  data: assistantData,
  platform: platformData,
  adminContext: adminContextData,
  requireAssistantToken: makeRequireAssistantToken({ store: assistantTokenStore }),
  preAuthLimiter: rateLimit({ name: "assistant-ip", max: 300, windowSeconds: 60, keyFrom: clientIp }),
  tokenLimiter: rateLimit({ name: "assistant-token", max: 60, windowSeconds: 60, keyFrom: (req) => req.assistant.tokenId }),
}));
app.use("/api", router);
const port = process.env.PORT || 3000;

/**
 * Kod geçerlilik süresi. 5 dk kullanıcıların posta gecikmesi/uygulama değiştirmesi
 * yüzünden sık sık yetmiyordu (destek geri bildirimi). 10 dk: 6 haneli kod için
 * deneme sayısı (OTP_MAX_ATTEMPTS=5), kod başına tek hesap ve adres başına 5 kod/gün
 * zaten brute-force'u kapattığı için süre uzatmak riski anlamlı artırmaz.
 * OTP_TTL_SECONDS ile 60..1800 arasında ayarlanır.
 */
const OTP_TTL_SECONDS = (() => {
  const n = Number(process.env.OTP_TTL_SECONDS);
  return Number.isInteger(n) && n >= 60 && n <= 1800 ? n : 600;
})();
/** Kod 6 haneli; sınırsız deneme kaba kuvvetle kırılabilir olurdu. */
const OTP_MAX_ATTEMPTS = 5;
/** İki gönderim arası bekleme — SMS/e-posta bombardımanını engeller. */
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const IS_DEV = process.env.NODE_ENV !== "production";

function loadOtpSecret() {
  const secret = process.env.OTP_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (!IS_DEV) throw new Error("OTP_SECRET üretimde en az 32 karakter olmalı");
  return "deployvera-development-otp-secret";
}

const OTP_SECRET = loadOtpSecret();

/** Panelin göreceği kullanıcı gövdesi. Parola ve şifreli alanlar dışarı çıkmaz. */
const publicUser = (user) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  surname: user.surname,
  role: user.role,
  status: user.status,
  created_at: user.created_at,
});

const generateOtp = () => {
  // Math.random() kriptografik değil; tahmin edilebilir kod üretmemeli.
  return String(crypto.randomInt(100000, 1000000));
};

const hashOtp = ({ otp, userId, purpose, target }) => {
  return crypto
    .createHash("sha256")
    .update(`${OTP_SECRET}:${otp}:${userId}:${purpose}:${target}`)
    .digest("hex");
};

/** Kullanıcı başına tek bekleyen kod; hedef anahtarda tutulmuyor (Redis'e PII yazmayalım). */
const otpKey = (userId, purpose) => `otp:${purpose.toLowerCase()}:${userId}`;
const otpAttemptsKey = (userId, purpose) => `otp:${purpose.toLowerCase()}:${userId}:attempts`;
const otpResendKey = (userId, purpose) => `otp:${purpose.toLowerCase()}:${userId}:resend`;

/**
 * Kodun gideceği yeri belirler.
 *
 * SMS sağlayıcısı BAĞLI DEĞİL. Telefonu olan kullanıcıyı SMS kanalına
 * yönlendirmek, ona "numaranıza kod gönderdik" deyip hiçbir şey
 * göndermemek demekti — kullanıcı gelmeyecek bir mesajı bekliyordu.
 * Sağlayıcı bağlanana kadar kod her zaman e-posta ile gidiyor.
 */
const SMS_ENABLED = netgsmConfigured();

const otpDestination = ({ email, phone }) => {
  const digits = normalizePhone(phone);
  return SMS_ENABLED && digits
    ? { channel: "SMS", target: digits }
    : { channel: "EMAIL", target: email };
};

/** Veritabanı satırından (telefon şifreli) aynı hedefi üretir. */
const otpDestinationFromRow = (user) =>
  otpDestination({ email: user.email, phone: decrypt(user.phone, "users.phone") });

/** Ekranda tam adres/numara göstermemek için: "yu****@..." / "*******33". */
const maskTarget = (target, channel) => {
  if (channel === "EMAIL") {
    const [name, domain] = target.split("@");
    if (!domain) return target;
    const visible = name.slice(0, 2);
    return `${visible}${"*".repeat(Math.max(1, name.length - 2))}@${domain}`;
  }
  return `${"*".repeat(Math.max(0, target.length - 4))}${target.slice(-4)}`;
};

/**
 * Kod üretir, hash'ini Redis'e yazar ve deneme sayacını sıfırlar.
 * Kayıt ve yeniden gönderim aynı yoldan geçsin diye tek yerde.
 */
const issueOtp = async (user, purpose = "REGISTER", { ip } = {}) => {
  const { channel, target } = otpDestination(user);
  // Posta alamayan alan adına (MX/A kaydı yok) kod gönderilmez: geri dönen posta
  // gönderici itibarını düşürür. Sonuç önbellekte; DNS'e ulaşılamazsa açık geçer.
  if (channel === "EMAIL") {
    const domain = await checkEmailDomain(user.email);
    if (!domain.ok) {
      console.warn(`[mail] kod gönderilmedi, alan adı posta almıyor (${maskTarget(target, channel)})`);
      return {
        otpSentTo: maskTarget(target, channel), otpChannel: channel,
        otpExpiresInSeconds: OTP_TTL_SECONDS, otpDelivered: false,
      };
    }
  }
  if (channel === "EMAIL" && await isRecipientSuppressed(user.email)) {
    return {
      otpSentTo: maskTarget(target, channel), otpChannel: channel,
      otpExpiresInSeconds: OTP_TTL_SECONDS, otpDelivered: false,
    };
  }
  const gate = await reserveAuthMail(user.email, ip);
  if (!gate.allowed) return {
    otpSentTo: maskTarget(target, channel), otpChannel: channel,
    otpExpiresInSeconds: OTP_TTL_SECONDS, otpDelivered: false,
  };
  const otp = generateOtp();

  await redisClient.set(otpKey(user.id, purpose), hashOtp({ otp, userId: user.id, purpose, target }), {
    EX: OTP_TTL_SECONDS,
  });
  await redisClient.del(otpAttemptsKey(user.id, purpose));

  let delivered = false;
  let deliveryError = null;

  try {
    const result = channel === "SMS"
      ? await sendNetgsmOtp({ to: target, otp })
      : await sendOtpMail({
        to: user.email,
        otp,
        expiresInSeconds: OTP_TTL_SECONDS,
        lang: user.lang,
        theme: user.theme,
      });
    delivered = result.delivered;
  } catch (error) {
    // Kod Redis'te duruyor; kullanıcı yeniden gönderim isteyebilir. Ama
    // sessizce geçemeyiz: kullanıcı gelmeyecek bir kodu beklerdi.
    deliveryError = error;
    await recordAuthMailFailure(user.email, error);
    console.error(`[mail] kod gönderilemedi (${maskTarget(user.email, "EMAIL")}): ${error.message}`);
  }

  if (!delivered && IS_DEV) {
    console.log(`[OTP] ${channel} kodu ${user.email}: ${otp}`);
  }

  return {
    otpSentTo: maskTarget(target, channel),
    otpChannel: channel,
    otpExpiresInSeconds: OTP_TTL_SECONDS,
    otpDelivered: delivered,
    // Kod yanıtta yalnızca GERÇEK GÖNDERİM YOKKEN dönüyor. Posta
    // yapılandırıldıysa bunu döndürmek gereksiz bir sızıntı olurdu.
    otp: !mailConfigured() && IS_DEV ? otp : undefined,
    deliveryError,
  };
};

/**
 * Doğrulanmamış (PENDING_VERIFICATION) hesaba yeni kod gönderir; giriş, tekrar kayıt
 * ve şifre sıfırlama aynı yolu kullanır. Kod yalnızca hesabın kendi adresine gider:
 * saldırgan başkasının adresiyle tetikleyince posta sahibine bir kod gider, hesap
 * ele geçirilemez (parola/profil ASLA bu yoldan değişmez). Adres başına 60 sn / 5 kod
 * günlük kısıt (otpThrottle) ve issueOtp içindeki posta bütçesi geçerlidir.
 * Dönüş: { sent, retryAfterSeconds?, info? } — info `otp` içermez.
 */
const sendPendingOtp = async (user, req) => {
  const throttle = await otpThrottle().reserve(user.email);
  if (!throttle.allowed) return { sent: false, retryAfterSeconds: throttle.retryAfterSeconds };
  const { deliveryError, otp: _devOtp, ...info } = await issueOtp(
    { ...user, phone: decrypt(user.phone, "users.phone"), lang: req.body?.lang, theme: req.body?.theme },
    "REGISTER", { ip: clientIp(req) },
  );
  return { sent: true, info };
};

router.get("/health", (req, res) => {
  res.json({ status: "API is working", timestamp: new Date().toISOString() });
});

const apiBaselineIpLimiter = rateLimit({
  name: "api-baseline-ip",
  max: 300,
  windowSeconds: 60,
  keyFrom: clientIp,
});
router.use((req, res, next) => {
  const path = String(req.path || "");
  if (
    path === "/health" ||
    path === "/payments/paddle/webhook" ||
    path === "/payments/iyzico/webhook" ||
    path === "/github/webhook" ||
    path === "/gitea/deploy-webhook"
  ) {
    return next();
  }
  return apiBaselineIpLimiter(req, res, next);
});

const journeyLimiter = rateLimit({
  name: "product-journey", max: 240, windowSeconds: 600, keyFrom: clientIp,
});

router.get("/measurement/consent",requireAuth,journeyLimiter,async(req,res)=>{
 try{const current=await readMeasurementConsent(req.user.id);res.json({choice:current?.choice??null,policyVersion:current?.policy_version??null});}
 catch{res.status(503).json({code:"MEASUREMENT_UNAVAILABLE"});}
});
router.put("/measurement/consent",requireAuth,journeyLimiter,async(req,res)=>{
 if(!validMeasurementChoice(req.body?.choice))return res.status(400).json({code:"MEASUREMENT_CHOICE_INVALID"});
 try{await saveMeasurementConsent(req.user.id,req.body.choice);res.sendStatus(204);}
 catch(error){console.error("[measurement] consent persistence failed");res.status(503).json({code:"MEASUREMENT_UNAVAILABLE"});}
});

const registrationFeedbackLimiter = rateLimit({
  name: "registration-feedback", max: 8, windowSeconds: 3600, keyFrom: clientIp,
});
router.post("/measurement/registration-feedback", registrationFeedbackLimiter, async (req, res) => {
  if (!isAllowedOrigin(req.headers.origin)) return res.sendStatus(403);
  try {
    await recordRegistrationFeedback(req.body || {});
    return res.sendStatus(204);
  } catch (error) {
    if (error instanceof ProductJourneyError) return res.status(400).json({ code: error.code });
    console.error("[journey] anonymous registration feedback unavailable:", error.message);
    return res.status(503).json({ code: "MEASUREMENT_UNAVAILABLE" });
  }
});

async function acceptJourneyEvent(req, res, userId = null) {
  try {
    await recordJourneyEvent(req.body || {}, userId);
    return res.sendStatus(204);
  } catch (error) {
    if (error instanceof ProductJourneyError) {
      return res.status(400).json({ status: error.message, code: error.code });
    }
    console.error("[journey] tarayıcı olayı kaydedilemedi:", error.message);
    return res.status(503).json({ status: "Measurement unavailable", code: "MEASUREMENT_UNAVAILABLE" });
  }
}

/** Onaya bağlı toplu davranış olayları (sendBeacon). IP/kullanıcı kimliği saklanmaz; VISITOR_BEHAVIOR_ENABLED=true gerekir. */
const behaviorLimiter = rateLimit({ name: "visitor-behavior", max: 60, windowSeconds: 600, keyFrom: clientIp });
router.post("/measurement/behavior", behaviorLimiter, async (req, res) => {
  if (!behaviorEnabled()) return res.sendStatus(204);
  if (!isAllowedOrigin(req.headers.origin)) return res.sendStatus(403);
  try {
    await recordBehaviorBatch(req.body || {});
    return res.sendStatus(204);
  } catch (error) {
    if (error instanceof BehaviorError) return res.status(400).json({ code: error.code });
    console.error("[behavior] olaylar kaydedilemedi:", error.message);
    return res.status(503).json({ code: "MEASUREMENT_UNAVAILABLE" });
  }
});

router.post("/measurement/journey", journeyLimiter, (req, res) => acceptJourneyEvent(req, res));
router.post("/measurement/journey/authenticated", requireAuth, journeyLimiter, (req, res) =>
  acceptJourneyEvent(req, res, req.user.id));

/**
 * Kayıtsız veya kayıtlı ziyaretçilerin sayfa görüntüleme, ülke/şehir ve kaynak/kampanya
 * talebini kaydeder (reklam hedefleme ve dönüşüm analizi için).
 */
const VISIT_FAILURE_LOG_INTERVAL_MS = 60_000;
let lastVisitFailureLoggedAt = 0;
/** Ziyaret kaydı hatasını dakikada en çok bir kez, yalnız hata kodu/adıyla (IP, yol, kullanıcı bilgisi olmadan) yazar. */
function logVisitRecordFailure(error) {
  const now = Date.now();
  if (now - lastVisitFailureLoggedAt < VISIT_FAILURE_LOG_INTERVAL_MS) return;
  lastVisitFailureLoggedAt = now;
  // Postgres veri hatalarının iletisi değer içerebilir (ör. geçersiz girdi); yalnız kodu, yeri ve bizim RAISE ettiğimiz sabit iletiler yazılır.
  const where = [error?.table_name, error?.column_name || error?.constraint_name].filter(Boolean).join(".");
  const raised = error?.code === "P0001" ? ` ${String(error.message).slice(0, 80)}` : "";
  console.error(`[measurement] ziyaret kaydı yazılamadı: ${error?.code || error?.name || "Error"}${where ? ` (${where})` : ""}${raised}`);
}

router.post("/measurement/visit", journeyLimiter, async (req, res) => {
  try {
    await recordVisitorPageView(req, { db: sql });
    return res.sendStatus(204);
  } catch (error) {
    // Ziyaretçiye hep 204 döner (ölçüm hatası sayfayı etkilemez) ama neden günlüğe yazılır; aksi halde kayıt sessizce durabiliyor.
    logVisitRecordFailure(error);
    return res.sendStatus(204);
  }
});

const githubDeployWebhookLimiter = rateLimit({
  name: "github-deploy-webhook", max: 60, windowSeconds: 60, keyFrom: clientIp,
});

router.post("/webhooks/github/deploy", githubDeployWebhookLimiter, async (req, res) => {
  const secret = process.env.GITHUB_DEPLOY_WEBHOOK_SECRET || "";
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const signature = req.get("X-Hub-Signature-256");

  if (!verifyGitHubWebhookSignature(rawBody, signature, secret)) {
    return res.status(401).json({ status: "Invalid webhook signature", code: "WEBHOOK_SIGNATURE_INVALID" });
  }
  if (req.get("X-GitHub-Event") !== "push") return res.status(202).json({ status: "Ignored event" });

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ status: "Invalid webhook payload", code: "WEBHOOK_PAYLOAD_INVALID" });
  }

  const push = pushCoordinates(payload);
  if (!push) return res.status(202).json({ status: "Ignored push" });

  const deliveryId = req.get("X-GitHub-Delivery");
  if (!deliveryId || !/^[a-f0-9-]{16,}$/i.test(deliveryId)) {
    return res.status(400).json({ status: "Invalid delivery id", code: "WEBHOOK_DELIVERY_INVALID" });
  }

  try {
    // Installation'sız (depo webhook'u) push müşteri dağıtımı tetikleyemez; yalnız altyapı hedefleri.
    const result = push.installationId
      ? await deployGitHubPush({ ...push, commit: payload.after, deliveryId })
      : { matched: 0, queued: 0, duplicates: 0, denied: 0, failed: 0 };
    const infrastructureTargets = result.matched === 0
      ? configuredInfrastructureTargetsForPush(push, pushChangedFiles(payload))
      : [];
    for (const infrastructureTarget of infrastructureTargets) {
      // Coolify kendi webhook'uyla aynı commit'i zaten kuyruğa aldıysa ikinci build açma.
      const history = await listApplicationDeployments(infrastructureTarget).catch(() => null);
      if (history && deploymentHistoryContainsCommit(history, payload.after)) { result.duplicates += 1; continue; }
      const key = `github:deploy-delivery:${deliveryId}:infrastructure:${infrastructureTarget}`;
      const accepted = await redisClient.set(key, "processing", { NX: true, EX: 300 });
      if (accepted !== "OK") { result.duplicates += 1; continue; }
      try {
        const queued = await triggerCoolifyDeploy(infrastructureTarget, { source: "PUSH", branch: push.branch });
        if (queued.ignored) { await redisClient.del(key); continue; }
        result.queued += 1;
        await redisClient.set(key, "queued", { EX: 86_400 }).catch((error) => {
          console.warn(`[github-webhook] altyapı teslimat kaydı uzatılamadı: ${error.message}`);
        });
      } catch (error) {
        await redisClient.del(key).catch(() => {});
        throw error;
      }
    }
    if (result.failed > 0) {
      return res.status(503).json({
        status: "Some deployments could not be queued",
        code: "DEPLOYMENT_BACKEND_UNAVAILABLE",
        queued: result.queued,
        failed: result.failed,
      });
    }
    console.info(
      `[github-webhook] ${deliveryId} ${push.fullName}@${push.branch}: ` +
      `${result.queued} kuyruk, ${result.duplicates} tekrar, ${result.denied} yetkisiz`,
    );
    return res.status(202).json({
      status: result.queued > 0 ? "Deployment queued" : "No matching deployment",
      queued: result.queued,
      duplicates: result.duplicates,
      denied: result.denied,
    });
  } catch (error) {
    console.error(`[github-webhook] deployment queue failed: ${error.message}`);
    return res.status(503).json({ status: "Deployment infrastructure unavailable", code: "DEPLOYMENT_BACKEND_UNAVAILABLE" });
  }
});

const gitlabDeployWebhookLimiter = rateLimit({
  name: "gitlab-deploy-webhook", max: 60, windowSeconds: 60, keyFrom: clientIp,
});

router.post("/webhooks/gitlab/deploy", gitlabDeployWebhookLimiter, async (req, res) => {
  if (req.get("X-Gitlab-Event") !== "Push Hook") {
    return res.status(202).json({ status: "Ignored event" });
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ status: "Invalid webhook payload", code: "WEBHOOK_PAYLOAD_INVALID" });
  }

  const deliveryId = req.get("X-Gitlab-Event-UUID");
  if (!deliveryId || !/^[a-f0-9-]{16,}$/i.test(deliveryId)) {
    return res.status(400).json({ status: "Invalid delivery id", code: "WEBHOOK_DELIVERY_INVALID" });
  }

  try {
    const target = await gitlab.webhookTarget(req.get("X-Gitlab-Token"), payload);
    if (!target) {
      return res.status(401).json({ status: "Invalid webhook target", code: "WEBHOOK_TARGET_INVALID" });
    }
    const accepted = await redisClient.set(
      `gitlab:deploy-delivery:${deliveryId}`,
      target.coolify_app_uuid,
      { NX: true, EX: 86_400 },
    );
    if (accepted !== "OK") return res.status(202).json({ status: "Duplicate delivery ignored" });
    const queued = await queuePushBuild(target.coolify_app_uuid, { branch: payload.ref.slice("refs/heads/".length), commit: payload.checkout_sha || payload.after });
    if (queued.ignored) return res.status(202).json({ status: queued.reason === "STOPPED_BY_USER" ? "Stopped by user; commit held" : "Branch mismatch ignored" });
    return res.status(202).json({ status: "Deployment queued" });
  } catch (error) {
    console.error(`[gitlab-webhook] deployment queue failed: ${error.message}`);
    return res.status(503).json({ status: "Deployment infrastructure unavailable", code: "DEPLOYMENT_BACKEND_UNAVAILABLE" });
  }
});

const giteaDeployWebhookLimiter = rateLimit({
  name: "gitea-deploy-webhook", max: 60, windowSeconds: 60, keyFrom: clientIp,
});

const giteaRelayLimiter = rateLimit({ name: "gitea-relay", max: 60, windowSeconds: 60, keyFrom: clientIp });
router.post("/webhooks/gitea/relay/:target", giteaRelayLimiter, createGiteaRelayHandler());

router.post("/webhooks/gitea/deploy", giteaDeployWebhookLimiter, async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ status: "Invalid webhook payload", code: "WEBHOOK_PAYLOAD_INVALID" });
  }
  // Kullanıcı depolarındaki hook'lar depoya özel türetilmiş sırla imzalanır; paylaşılan
  // sistem sırrı yalnız yönetici tarafından kurulan sistem webhook'u içindir.
  const signature = req.get("X-Gitea-Signature");
  const repositoryId = Number(payload?.repository?.id);
  const repositorySigned = verifyGiteaWebhookSignature(rawBody, signature, giteaOAuth.pushWebhookSecret(repositoryId));
  const systemSigned = !repositorySigned && verifyGiteaWebhookSignature(rawBody, signature, process.env.GITEA_DEPLOY_WEBHOOK_SECRET || "");
  if (!repositorySigned && !systemSigned) {
    return res.status(401).json({ status: "Invalid webhook signature", code: "WEBHOOK_SIGNATURE_INVALID" });
  }
  if (req.get("X-Gitea-Event") !== "push") return res.status(202).json({ status: "Ignored event" });
  const push = giteaPushCoordinates(payload);
  if (!push) return res.status(202).json({ status: "Ignored push" });

  const deliveryId = req.get("X-Gitea-Delivery");
  if (!deliveryId || !/^[a-f0-9-]{16,}$/i.test(deliveryId)) {
    return res.status(400).json({ status: "Invalid delivery id", code: "WEBHOOK_DELIVERY_INVALID" });
  }
  try {
    // Depoya özel imza: yalnız imzalanan repository.id ile eşleşen dağıtımlar tetiklenir.
    const result = await deployGiteaPush({ ...push, deliveryId, signedRepositoryId: repositorySigned ? repositoryId : null });
    if (result.failed > 0) {
      return res.status(503).json({
        status: "Some deployments could not be queued", code: "DEPLOYMENT_BACKEND_UNAVAILABLE",
        queued: result.queued, failed: result.failed,
      });
    }
    console.info(`[gitea-webhook] ${deliveryId} ${push.fullName}@${push.branch}: ${result.queued} kuyruk, ${result.duplicates} tekrar`);
    return res.status(202).json({
      status: result.queued > 0 ? "Deployment queued" : "No matching deployment",
      queued: result.queued,
      duplicates: result.duplicates,
    });
  } catch (error) {
    console.error(`[gitea-webhook] deployment queue failed: ${error.message}`);
    return res.status(503).json({ status: "Deployment infrastructure unavailable", code: "DEPLOYMENT_BACKEND_UNAVAILABLE" });
  }
});

// Kaba kuvvete karşı bilerek yavaşlatma (src/lib/auth-tarpit.js); hız sınırlarının önünde, DB işinden önce.
const tarpitEmail = (name) => tarpit.gate({ name, accountFrom: (req) => req.body?.email, ipFrom: clientIp });
const tarpitToken = (name, field) => tarpit.gate({ name, accountFrom: (req) => req.body?.[field], ipFrom: clientIp });
const tarpitUser = (name) => tarpit.gate({ name, accountFrom: (req) => req.user?.id ?? req.admin?.id, ipFrom: clientIp });
const tarpitFloor = tarpit.floor({ ipFrom: clientIp });

// İki BAĞIMSIZ kova gerekir: birleşik IP+hesap anahtarı, saldırgan IP
// değiştirdiğinde aynı hesaba sınırsız deneme hakkı verirdi.
const loginIpLimiter = rateLimit({ name: "login-ip", max: 30, windowSeconds: 900, keyFrom: clientIp });
const loginAccountLimiter = rateLimit({ name: "login-account", max: 10, windowSeconds: 900, keyFrom: normalizedEmail });

// Örnek Workspace: giriş tanımlayıcısı e-posta ya da kullanıcı adıdır; alan `email` (yedek: username/identifier).
const internalLoginIdentifier = (req, _res, next) => {
  if (internalMode() && req.body && !req.body.email) req.body.email = req.body.username ?? req.body.identifier;
  next();
};

// Internal: kullanıcı adı, hesap başına sınırlayıcıdan ÖNCE e-postaya çözülür; böylece "ali" ve hesabın
// e-postası aynı deneme kovasını paylaşır. IP sınırlayıcısından sonra çalışır (sel, veritabanına inmez).
// Eşleşme yoksa değer olduğu gibi kalır; yanıt değişmez.
const internalResolveLoginUsername = async (req, _res, next) => {
  try {
    const raw = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    if (internalMode() && raw && !raw.includes("@")) {
      const [found] = await sql`SELECT auth_email_for_username(${raw}) AS email`;
      if (found?.email) req.body.email = found.email;
    }
  } catch (error) {
    console.warn(`[auth] kullanıcı adı çözülemedi: ${error.message}`);
  }
  next();
};

router.post("/login", internalLoginIdentifier, tarpitEmail("login"), loginIpLimiter, internalResolveLoginUsername, loginAccountLimiter, reqBody(["email", "password"]), async (req, res) => {
  const { password, remember = false } = req.body;
  let email = String(req.body.email).trim();

  try {
    if (internalMode() && !email.includes("@")) {
      // Kullanıcı adı → e-posta; bulunamazsa olduğu gibi aranır ve aynı INVALID_CREDENTIALS yanıtı döner.
      const [found] = await sql`SELECT auth_email_for_username(${email}) AS email`;
      if (found?.email) email = found.email;
    }
    const [user] = await sql`SELECT * FROM auth_find_by_email(${email})`;

    if (!user || !await bcrypt.compare(password, user.password)) {
      authFail(req, user ? "wrong_password" : "unknown_user", "INVALID_CREDENTIALS", email);
      // Kayıt hatası girişi engellemesin diye ayrık .catch; sonucu beklemiyoruz.
      void logLogin(user?.id, email, { success: false, reason: "INVALID_CREDENTIALS", ...deviceInfoFrom(req) })
        .catch((error) => console.warn(`[auth] giriş kaydı yazılamadı: ${error.message}`));
      return res.status(400).json({
        status: "Invalid email or password",
        code: "INVALID_CREDENTIALS",
      });
    }

    if (internalMode()) {
      const blocked = await internalAccountGate.blockedReason(user.id);
      if (blocked) {
        authFail(req, "locked", blocked, email);
        void logLogin(user.id, user.email, { success: false, reason: blocked, ...deviceInfoFrom(req) })
          .catch((error) => console.warn(`[auth] giriş kaydı yazılamadı: ${error.message}`));
        return res.status(403).json({
          status: blocked === "ACCOUNT_EXPIRED" ? "Account has expired" : "Account is disabled",
          code: blocked,
        });
      }
    }

    // Panelin "doğrulama ekranına yönlendir" ile "hesap askıda" durumlarını
    // ayırt edebilmesi için durumu `code` alanında da veriyoruz; metne göre
    // dallanmak kırılgan olurdu.
    if (user.status !== "ACTIVE") {
      if (user.status !== "PENDING_VERIFICATION") authFail(req, "locked", user.status, email);
      const supportToken = user.status === "SUSPENDED" ? issueSuspendedSupportToken(user) : undefined;
      // Parola doğru ama e-posta doğrulanmamış: kodu kaybolmuş/süresi dolmuş kullanıcı
      // çıkmaza düşmesin diye taze kod gönderilir (parola kanıtı + adres kısıtı var).
      let resume = {};
      if (user.status === "PENDING_VERIFICATION") {
        try {
          const sent = await sendPendingOtp(user, req);
          resume = sent.sent
            ? sent.info
            : { retryAfterSeconds: sent.retryAfterSeconds, otpExpiresInSeconds: OTP_TTL_SECONDS };
        } catch (error) {
          console.error(`[auth] bekleyen hesaba kod gönderilemedi: ${error.message}`);
        }
      }
      return res.status(400).json({
        status: "User is not active",
        code: user.status,
        email: user.email,
        ...resume,
        ...(supportToken ? { supportToken } : {}),
      });
    }

    // İkinci faktör kuruluysa oturum HENÜZ açılmıyor. Erişim jetonunu
    // koddan önce vermek, 2FA'yı tamamen anlamsız kılardı.
    const mfaState = await mfa.getState(user.id);
    if (!internalMode() && mfaState.enabled) {
      const challenge = await mfa.createChallenge(user.id, credentialProof(user.password));
      return res.status(200).json({
        status: "Second factor required",
        code: "MFA_REQUIRED",
        challengeToken: challenge.token,
        expiresInSeconds: challenge.expiresInSeconds,
      });
    }

    // Şifresinin süresi dolmuşsa oturum açılmıyor; önce değiştirmesi gerek.
    const policy = await passwordPolicy(user.id);
    if (policy.expired) {
      const challenge = await createChangeChallenge(user.id, credentialProof(user.password));
      return res.status(200).json({
        status: "Password change required",
        code: "PASSWORD_CHANGE_REQUIRED",
        reason: policy.mustChange ? "ADMIN_RESET" : "EXPIRED",
        changeToken: challenge.token,
        expiresInSeconds: challenge.expiresInSeconds,
      });
    }

    return completeLogin(req, res, user, remember);
  } catch (error) {
    res.status(500).json({ status: "Error logging in", error: error.message });
  }
});

// Shared across all public auth-email endpoints, including unknown recipients.
const authMailIpLimiter = rateLimit({ name: "auth-mail-request-ip", max: 6, windowSeconds: 3600, keyFrom: clientIp });
const authMailDailyIpLimiter = rateLimit({ name: "auth-mail-request-ip-day", max: 15, windowSeconds: 86400, keyFrom: clientIp });
const registerIpLimiter = rateLimit({ name: "register-ip", max: 3, windowSeconds: 3600, keyFrom: clientIp });
const registerAccountLimiter = rateLimit({ name: "register-account", max: 2, windowSeconds: 3600, keyFrom: normalizedEmail });
// Aynı /24'ten saatte en fazla SIGNUP_IP24_HOURLY_LIMIT (varsayılan 10) kayıt: bot çiftlikleri tek IP'yi aşar.
const registerIpPrefixLimiter = rateLimit({ name: "register-ip24", max: () => signupIpPrefixLimit(), windowSeconds: 3600, keyFrom: (req) => ipPrefix(clientIp(req)) });
// Bülten: aynı /24'ten saatte en fazla 3 kayıt (NEWSLETTER_IP24_HOURLY_LIMIT).
const newsletterIpPrefixLimiter = rateLimit({ name: "newsletter-ip24", max: () => newsletterIpPrefixLimit(), windowSeconds: 3600, keyFrom: (req) => ipPrefix(clientIp(req)) });
// GlitchTip kimlik-hata yan kanalı: yalnız hesap tanımlayıcısı verilir (burada özetlenir); yanıtları etkilemez.
const authFail = (req, kind, outcome, account = "") =>
  reportAuthFailure({ kind, outcome, account, ip: clientIp(req), userAgent: req.headers?.["user-agent"], route: req.route?.path });
const turnstileGate = requireTurnstile({ ipFrom: clientIp, onFail: (req, reason) => authFail(req, "turnstile_failed", reason, req.body?.email) });
let otpThrottleInstance;
const otpThrottle = () => (otpThrottleInstance ??= createOtpThrottle(redisClient));
const publicContactLimiter = rateLimit({
  name: "public-contact", max: 5, windowSeconds: 3600, keyFrom: clientIp,
});
const newsletterLimiter = rateLimit({
  name: "newsletter", max: 8, windowSeconds: 3600, keyFrom: clientIp,
});

const newsletterConfirmBase = () =>
  process.env.NEWSLETTER_CONFIRM_URL
  || `${(process.env.PANEL_URL || (process.env.CORS_ORIGIN || "").split(",")[0].trim() || "http://localhost:5173").replace(/\/+$/, "")}/newsletter/confirm`;
const newsletterSubscriptions = () => createSubscriptionService({
  store: sqlStore(sql),
  reserveMail: reserveNewsletterConfirmMail,
  sendConfirmMail: sendNewsletterConfirmMail,
  onMailFailure: (address, error) => {
    void recordAuthMailFailure(address, error);
    console.error(`[newsletter] onay e-postası gönderilemedi: ${error.message}`);
  },
  secret: process.env.SESSION_SECRET,
  confirmBaseUrl: newsletterConfirmBase(),
});

// Çift onay: abonelik PENDING yazılır, posta sahibi bağlantıyı onaylayana kadar
// kampanya almaz. Yanıt her durumda aynıdır (adres var/yok sızmaz).
router.post("/newsletter", newsletterLimiter, newsletterIpPrefixLimiter, reqBody(["email"]), turnstileGate, async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const lang = normalizeMailLang(req.body.lang);

  // Botların doldurduğu görünmez alan gerçek kayıt üretmez.
  if (String(req.body.website || "").trim()) {
    return res.status(202).json({ status: "Subscribed" });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ status: "Invalid email", code: "NEWSLETTER_INVALID" });
  }
  if (isDisposableEmail(email)) {
    return res.status(400).json({ status: "Disposable email is not allowed", code: "EMAIL_DISPOSABLE" });
  }
  if (!process.env.SESSION_SECRET) {
    return res.status(503).json({ status: "Newsletter unavailable", code: "NEWSLETTER_NOT_CONFIGURED" });
  }
  const domain = await checkEmailDomain(email);
  if (!domain.ok) {
    return res.status(400).json({ status: "Email domain cannot receive mail", code: "EMAIL_DOMAIN_UNREACHABLE" });
  }
  // Bastırılmış (bounce/şikâyet) adrese ya da 24 saat içinde onay postası gitmiş adrese yeni onay gitmez;
  // yanıt aynı kalır, adres bilgisi sızmaz.
  if (await isRecipientSuppressed(email) || !(await reserveNewsletterConfirmOnce(redisClient, email))) {
    return res.status(202).json({ status: "Subscribed" });
  }
  try {
    await newsletterSubscriptions().subscribe({ email, lang, ip: clientIp(req) });
  } catch (error) {
    console.error(`[newsletter] abonelik yazılamadı: ${error.message}`);
    return res.status(500).json({ status: "Error", code: "NEWSLETTER_FAILED" });
  }
  return res.status(202).json({ status: "Subscribed" });
});

// Onay bağlantısı panel sayfasına gider; sayfa buraya POST eder. GET yalnızca
// düğmeli bir sayfa gösterir: posta tarayıcıları bağlantıyı önceden açıp
// aboneliği kendiliğinden onaylamasın.
const newsletterConfirmLimiter = rateLimit({ name: "newsletter-confirm", max: 20, windowSeconds: 3600, keyFrom: clientIp });
router.get("/newsletter/confirm", newsletterConfirmLimiter, (req, res) => {
  const attr = (value) => String(value ?? "").slice(0, 300).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" });
  res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${attr(internalMode() ? internalBrandName() : "DeployVera")}</title><body style="font-family:system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem"><h1>Confirm subscription / Aboneliği onayla</h1><form method="post" action=""><input type="hidden" name="email" value="${attr(req.query.e)}"><input type="hidden" name="token" value="${attr(req.query.t)}"><button type="submit" style="padding:.7rem 1.2rem;font-size:1rem">Confirm / Onayla</button></form></body>`);
});
router.post("/newsletter/confirm", newsletterConfirmLimiter, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  const email = normalizeNewsletterEmail(req.query.e ?? req.body?.email);
  const token = String(req.query.t ?? req.body?.token ?? "");
  try {
    const result = await newsletterSubscriptions().confirm({ email, token });
    if (!result.ok) return res.status(400).json({ status: "Invalid or expired confirmation link", code: "NEWSLETTER_CONFIRM_INVALID" });
    return res.json({ status: "Confirmed" });
  } catch (error) {
    console.error(`[newsletter] onay yazılamadı: ${error.message}`);
    return res.status(500).json({ status: "Error", code: "NEWSLETTER_FAILED" });
  }
});

router.post(
  "/contact",
  publicContactLimiter,
  reqBody(["name", "email", "subject", "message"]),
  async (req, res) => {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const subject = String(req.body.subject || "").trim();
    const message = String(req.body.message || "").trim();
    const lang = normalizeMailLang(req.body.lang);

    // Görünmez alanı bot doldurursa posta üretmeden başarılı görünür.
    if (String(req.body.website || "").trim()) {
      return res.status(202).json({ status: "Message received" });
    }
    if (
      name.length < 2 || name.length > 100 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      subject.length < 3 || subject.length > 160 ||
      message.length < 10 || message.length > 5000
    ) {
      return res.status(400).json({ status: "Invalid contact form", code: "CONTACT_INVALID" });
    }

    try {
      await sendPublicContactMail({ name, email, subject, message, lang });
      return res.status(202).json({ status: "Message received" });
    } catch (error) {
      console.error("[contact] mesaj gönderilemedi", error);
      return res.status(503).json({ status: "Contact unavailable", code: "CONTACT_UNAVAILABLE" });
    }
  },
);

// Kayıt kapısı en üstte (internalSignupLock); bu noktada ayrıca bir şey gerekmez.

router.post("/register", tarpitFloor, authMailIpLimiter, authMailDailyIpLimiter, registerIpLimiter, registerIpPrefixLimiter, registerAccountLimiter, reqBody(["email", "password"]), turnstileGate, async (req, res) => {
  const {
    email: rawEmail,
    password,
    name = null,
    surname = null,
    phone = null,
    address = null,
    city = null,
    country = null,
    zip = null,
    birthdate = null,
    gender = null,
    socialSecurityNumber = null,
    marketingConsent = false,
  } = req.body;
  // Botların doldurduğu görünmez alan: hesap/posta üretilmez, genel yanıt döner.
  // Panel bu alanı göndermez, gerçek kullanıcıyı etkilemez.
  if (String(req.body.website || "").trim()) {
    return res.status(202).json({ status: "Accepted" });
  }
  const legalAcceptance = internalMode() ? null : readLegalAcceptance(req, res, "REGISTER");
  if (!internalMode() && !legalAcceptance) return;
  const email = normalizeEmailAddress(rawEmail);
  const lang = normalizeMailLang(req.body.lang);

  if (!isPracticalEmailAddress(email)) {
    return res.status(400).json({ status: "Invalid email", code: "EMAIL_INVALID" });
  }
  if (isDisposableEmail(email)) {
    return res.status(400).json({ status: "Disposable email is not allowed", code: "EMAIL_DISPOSABLE" });
  }
  if (internalMode() && !isInternalEmail(email)) {
    return res.status(403).json({
      status: `Only @${internalAllowedEmailDomain()} email addresses can register`,
      code: "EMAIL_DOMAIN_NOT_ALLOWED",
    });
  }

  const emailDomain = await checkEmailDomain(email);
  if (!emailDomain.ok) {
    return res.status(400).json({ status: "Email domain cannot receive mail", code: "EMAIL_DOMAIN_UNREACHABLE" });
  }
  // SES hard-bounce/şikâyet listesindeki adrese hesap açılmaz ve OTP gitmez; kullanıcı adresi düzeltebilir.
  if (await isRecipientSuppressed(email)) {
    return res.status(400).json({ status: "Emails to this address bounce", code: "EMAIL_UNDELIVERABLE" });
  }
  // Doğrulanmamış hesapla aynı adresle tekrar kayıt: hata vermek yerine kayıt DEVAM ettirilir.
  // Yeni parola/profil YAZILMAZ — aksi halde başkasının adresiyle kayıt açan saldırgan, posta
  // sahibi kodu girince hesabı kendi parolasıyla ele geçirirdi. Kod yalnızca adres sahibine gider;
  // doğrulayınca kullanıcı oturum alır, parolayı unuttuysa "Şifremi unuttum" ile değiştirir.
  // SUSPENDED/ACTIVE vb. durumlar aşağıdaki IDENTITY_TAKEN yolunda kalır (askı bypass edilemez).
  try {
    const [pending] = await sql`SELECT * FROM auth_find_by_email(${email})`;
    if (pending && pending.status === "PENDING_VERIFICATION") {
      const sent = await sendPendingOtp({ ...pending, lang }, req);
      if (!sent.sent) return sendThrottled(res, sent.retryAfterSeconds);
      return res.status(201).json({
        status: "User registered successfully. OTP sent for verification.",
        timestamp: new Date().toISOString(),
        user: { email: pending.email, status: pending.status },
        resumed: true,
        ...sent.info,
      });
    }
  } catch (error) {
    return res.status(500).json({ status: "Error registering user", error: error.message });
  }
  // Toplu kayıt: kamuya açık olmayan bir alan adından son 7 günde SIGNUP_BULK_DOMAIN_LIMIT (varsayılan 3) hesap açıldıysa
  // yenisi açılmaz (kurumsal alan adı gerçekse destek elle açar). Veritabanı hatasında engellenmez.
  if (!internalMode() && (await isBulkSignupDomain(email, { db: sql }))) {
    return res.status(403).json({
      status: "Too many accounts were created from this email domain recently. Please contact support to open your account.",
      code: "EMAIL_DOMAIN_BULK",
    });
  }

  if (typeof password !== "string" || password.length < MIN_LENGTH) {
    return res.status(400).json({
      status: `Şifre en az ${MIN_LENGTH} karakter olmalı`,
      code: "PASSWORD_TOO_SHORT",
      minLength: MIN_LENGTH,
    });
  }
  if (socialSecurityNumber && !isValidTurkishNationalId(socialSecurityNumber)) {
    return res.status(400).json({ status: "Invalid national ID", code: "PROFILE_NATIONAL_ID_INVALID" });
  }
  // Panel-API eşdeğerliği: ad soyad >= 3, telefon verilirse 10-15 rakam, profil alanı uzunlukları.
  const signupProblem = signupProfileProblem(req.body);
  if (signupProblem) {
    return res.status(400).json({ status: "Invalid registration details", code: signupProblem.code });
  }
  const phoneDigits = normalizePhone(phone);
  if (internalMode() && (!phoneDigits || phoneDigits.length < 10 || phoneDigits.length > 12)) {
    return res.status(400).json({ status: "Valid phone is required", code: "PROFILE_PHONE_INVALID" });
  }

  try {
    // Şifreli sütunlarda eşitlik sorgusu çalışmaz; çakışmayı kör indeks
    // üzerinden arıyoruz (bkz. db/002_encryption.sql).
    const phoneHash = phoneIndex(phone);
    const nationalIdHash = nationalIdIndex(socialSecurityNumber);

    const [{ auth_identity_exists: exists }] = await sql`
      SELECT auth_identity_exists(${email}, ${phoneHash}, ${nationalIdHash})
    `;

    if (exists) {
      return res.status(400).json({
        status: "User already exists",
        code: "IDENTITY_TAKEN",
      });
    }

    // Adres başına OTP kısıtı: hesap açılmadan, posta üretmeden önce.
    const throttle = await otpThrottle().reserve(email);
    if (!throttle.allowed) return sendThrottled(res, throttle.retryAfterSeconds);

    const hashedPassword = await bcrypt.hash(password, 10);

    // TC kimlik, telefon ve adres geri döndürülebilir olmalı — hash'lenemez,
    // bu yüzden şifreleyerek yazıyoruz. Anahtar veritabanında değil.
    // Hesap ve açıkça istenen kampanya aboneliği tek işlemde yazılır. Böylece
    // kayıt başarılı görünüp izin kaydının sessizce kaybolduğu yarım durum yoktur.
    const newUser = await sql.begin(async (tx) => {
      const [createdUser] = await tx`
        SELECT * FROM auth_register(
          ${email},
          ${hashedPassword},
          ${name},
          ${surname},
          ${encrypt(phone, "users.phone")},
          ${phoneHash},
          ${encrypt(address, "users.address")},
          ${city},
          ${country},
          ${zip},
          ${"user"},
          ${birthdate || null},
          ${gender},
          ${encrypt(socialSecurityNumber, "users.social_security_number")},
          ${nationalIdHash}
        )
      `;

      await tx`SELECT set_user_preferred_language(${createdUser.id}, ${lang})`;

      if (legalAcceptance) {
        await tx`SELECT set_config('app.user_id',${createdUser.id},true)`;
        await recordLegalAcceptance(tx,createdUser.id,"REGISTER",legalAcceptance);
      }

      if (marketingConsent === true) {
        // Posta sahibi henüz kanıtlanmadı: abonelik PENDING; OTP doğrulaması ACTIVE yapar.
        await upsertPendingSubscriber(tx, { email, lang, source: "REGISTRATION" });
      }

      return createdUser;
    });

    const { deliveryError, ...otpInfo } = await issueOtp({ ...newUser, phone, lang: req.body.lang, theme: req.body.theme }, "REGISTER", { ip: clientIp(req) });
    await Promise.race([
      Promise.allSettled([
        captureAttribution(newUser.id, req.body),
        recordUserSignupGeo(newUser.id, req),
      ]),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    recordServerJourney(newUser.id, "registration_submit");
    void onSignup({ userId: newUser.id, email, ip: clientIp(req) });

    const rawReferralCode = String(req.body.referralCode || req.body.ref || "").trim();
    if (rawReferralCode) {
      sql`SELECT * FROM apply_referral_code(${newUser.id}, ${rawReferralCode})`
        .then(([ref]) => {
          if (ref?.applied && ref.referrer_email) {
            return sendReferralJoinedMail({
              to: ref.referrer_email,
              name: ref.referrer_name,
              lang: ref.referrer_language || "en",
            });
          }
        })
        .catch((err) => console.warn(`[referral] apply failed: ${err.message}`));
    }

    // Burada oturum AÇILMAZ. Kayıtta refresh token verilseydi hesap
    // PENDING_VERIFICATION iken bile tazeleme ile erişim jetonu alınabilir,
    // yani OTP adımı tamamen atlanabilirdi. Oturum doğrulamadan sonra başlar.
    res.status(201).json({
      status: "User registered successfully. OTP sent for verification.",
      timestamp: new Date().toISOString(),
      user: publicUser(newUser),
      ...otpInfo,
    });
  } catch (error) {
    res.status(500).json({ status: "Error registering user", error: error.message });
  }
});

const otpVerifyIpLimiter = rateLimit({ name: "otp-verify-ip", max: 30, windowSeconds: 900, keyFrom: clientIp });
const otpVerifyAccountLimiter = rateLimit({ name: "otp-verify-account", max: 10, windowSeconds: 900, keyFrom: normalizedEmail });

router.post("/verify-otp", tarpitEmail("verify-otp"), otpVerifyIpLimiter, otpVerifyAccountLimiter, reqBody(["email", "otp"]), async (req, res) => {
  const { email, otp } = req.body;
  const purpose = "REGISTER";

  try {
    const [user] = await sql`SELECT * FROM auth_find_by_email(${email})`;

    // Doğrulama ucu bir e-posta adresinin kayıtlı/aktif olup olmadığını
    // ayırt ettirmemeli. Bütün uygun olmayan hesap durumları aynı yanıtı alır.
    if (!user || user.status !== "PENDING_VERIFICATION") {
      authFail(req, "otp_failed", user ? "NOT_PENDING" : "UNKNOWN_USER", email);
      return res.status(400).json({
        status: "Invalid or expired OTP",
        code: "OTP_INVALID",
      });
    }

    const storedHash = await redisClient.get(otpKey(user.id, purpose));
    if (!storedHash) {
      authFail(req, "otp_failed", "OTP_EXPIRED", email);
      return res.status(400).json({ status: "Invalid or expired OTP", code: "OTP_EXPIRED" });
    }

    // Denemeyi önce sayıyoruz: doğrulama başarısız olsa da sayaç artmalı.
    const attempts = await redisClient.incr(otpAttemptsKey(user.id, purpose));
    if (attempts === 1) {
      await redisClient.expire(otpAttemptsKey(user.id, purpose), OTP_TTL_SECONDS);
    }

    if (attempts > OTP_MAX_ATTEMPTS) {
      // Hak bitti: kodu düşürüyoruz, kullanıcı yeni kod istemek zorunda.
      await redisClient.del(otpKey(user.id, purpose));
      authFail(req, "locked", "OTP_TOO_MANY_ATTEMPTS", email);
      return res.status(429).json({
        status: "Too many attempts. Request a new code.",
        code: "TOO_MANY_ATTEMPTS",
        attemptsLeft: 0,
      });
    }

    const { target } = otpDestinationFromRow(user);
    const givenHash = hashOtp({ otp, userId: user.id, purpose, target });

    const given = Buffer.from(givenHash);
    const want = Buffer.from(storedHash);
    const matches = given.length === want.length && crypto.timingSafeEqual(given, want);

    if (!matches) {
      authFail(req, "otp_failed", "OTP_INVALID", email);
      return res.status(400).json({
        status: "Invalid or expired OTP",
        code: "OTP_INVALID",
        attemptsLeft: OTP_MAX_ATTEMPTS - attempts,
      });
    }

    const [{ auth_mark_verified: verified }] = await sql`
      SELECT auth_mark_verified(${user.id})
    `;

    if (!verified) {
      return res.status(400).json({
        status: "Account is already verified",
        code: "ALREADY_VERIFIED",
      });
    }

    // Only the atomic PENDING_VERIFICATION → ACTIVE winner notifies admins.
    // Failed/replayed OTPs never reach here; SMTP failure cannot undo activation.
    let enrichedUser = { ...user, status: "ACTIVE", email_verified: true };
    if (!enrichedUser.signup_country_code && typeof lookupIpGeo === "function") {
      const fallbackIp = enrichedUser.signup_ip || clientIp(req);
      const geo = await Promise.race([
        lookupIpGeo(fallbackIp),
        new Promise((resolve) => setTimeout(() => resolve(null), 1200)),
      ]).catch(() => null);
      if (geo) {
        enrichedUser = {
          ...enrichedUser,
          signup_ip: enrichedUser.signup_ip || fallbackIp,
          signup_country_code: geo.countryCode || enrichedUser.signup_country_code,
          signup_country: geo.countryName || enrichedUser.signup_country,
          signup_city: geo.city || enrichedUser.signup_city,
          signup_isp: geo.isp || enrichedUser.signup_isp,
        };
      }
    }
    // Kaçıncı müşteri olduğu bildirime eklenir; okunamazsa satır yazılmaz, aktivasyon etkilenmez.
    const customerNumber = await sql`SELECT customer_ordinal(${user.id}) AS n`
      .then(([row]) => (row?.n == null ? null : Number(row.n)))
      .catch(() => null);
    void sendAdminVerifiedUserMail({
      user: enrichedUser,
      customerNumber,
      registeredAt: user.created_at,
      verifiedAt: new Date(),
    }).catch((error) => {
      console.warn(`[mail] doğrulanan hesap yönetici bildirimi gönderilemedi: ${error.message}`);
    });

    // Her yeni hesaba kurucudan tek seferlik karşılama notu; kapalıyken satır yazılmaz.
    void enqueueOnboardingNudge(user.id).catch((error) => {
      console.warn(`[onboarding-nudge] sıraya alınamadı: ${error.message}`);
    });

    // Posta sahibi OTP ile kanıtlandı: kayıt formundaki bülten izni ACTIVE olur.
    void activateRegistrationSubscriber(sql, user.email).catch((error) => {
      console.warn(`[newsletter] kayıt aboneliği onaylanamadı: ${error.message}`);
    });

    // 100. aktif doğrulanmış kullanıcıya ömür boyu %50 hediyesi (db/190); eşik dışında hiçbir şey yapmaz.
    void awardUserMilestone(user.id).catch((error) => {
      console.warn(`[user-milestone] kontrol edilemedi: ${error.message}`);
    });

    void recordMarketingEvent(user.id, "signup_completed");
    recordServerJourney(user.id, "email_verification");

    await redisClient.del(otpKey(user.id, purpose));
    await redisClient.del(otpAttemptsKey(user.id, purpose));

    // Hesap bu noktada ACTIVE; kullanıcıyı bir de giriş ekranına göndermeye
    // gerek yok. Kayıtta "beni hatırla" sorulmadığı için oturum çerezi
    // kalıcı değil: tarayıcı kapanınca düşer.
    const activeUser = { ...user, status: "ACTIVE" };
    const { token, expiresInSeconds } = issueToken(activeUser);
    const session = await startSession(user.id, {
      remembered: false,
      ...deviceInfoFrom(req),
    });
    setRefreshCookie(res, session.token, { remembered: false, ttlSeconds: session.ttlSeconds });

    res.json({
      status: "OTP verified successfully",
      timestamp: new Date().toISOString(),
      token,
      expiresInSeconds,
      remembered: false,
      user: publicUser(activeUser),
    });
  } catch (error) {
    res.status(500).json({ status: "Error verifying OTP", error: error.message });
  }
});

/**
 * Kodu yeniden gönderir. Doğrulama ekranındaki "kod gelmedi" durumu için
 * gerekli — bu olmadan kullanıcının kodu kaybetmesi çıkmaz sokak oluyor.
 */
const resendIpLimiter = rateLimit({ name: "resend-ip", max: 5, windowSeconds: 3600, keyFrom: clientIp });
// IP + e-posta anahtarı: anonim bir istek sahibin sayacını tüketemez (denetim: recipient-budget-unauthenticated-exhaustion).
const resendAccountLimiter = rateLimit({ name: "resend-account", max: 2, windowSeconds: 3600, keyFrom: ipAndEmail });

router.post("/resend-otp", authMailIpLimiter, authMailDailyIpLimiter, resendIpLimiter, resendAccountLimiter, reqBody(["email"]), turnstileGate, async (req, res) => {
  const { email } = req.body;
  const purpose = "REGISTER";

  try {
    // Hesap varlığından bağımsız: bastırılmış adrese kod gönderilmez, kullanıcı adresi düzeltebilir.
    const address = normalizeEmailAddress(email);
    if (address && await isRecipientSuppressed(address)) {
      return res.status(400).json({ status: "Emails to this address bounce", code: "EMAIL_UNDELIVERABLE" });
    }
    // Adres başına 60 sn / 24 saat kısıtı; hesap varlığına bakmaz, yanıt hesabı sızdırmaz.
    if (address) {
      const throttle = await otpThrottle().reserve(address);
      if (!throttle.allowed) return sendThrottled(res, throttle.retryAfterSeconds);
    }

    const [user] = await sql`SELECT * FROM auth_find_by_email(${email})`;

    // Kullanıcının varlığı ve doğrulama durumu dışarı sızmamalı. Var olmayan,
    // zaten doğrulanmış ve cooldown'daki adresler aynı yanıtı alır.
    const accepted = () => res.json({
      status: "If verification is pending, a new code has been sent.",
      timestamp: new Date().toISOString(),
    });
    if (!user || user.status !== "PENDING_VERIFICATION") return accepted();

    // NX: anahtar yoksa yazılır. Yazılamadıysa bekleme süresi dolmamış.
    const allowed = await redisClient.set(otpResendKey(user.id, purpose), "1", {
      EX: OTP_RESEND_COOLDOWN_SECONDS,
      NX: true,
    });

    if (!allowed) return accepted();

    await issueOtp(
      { ...user, phone: decrypt(user.phone, "users.phone"), lang: req.body.lang, theme: req.body.theme },
      purpose, { ip: clientIp(req) },
    );

    // Teslimat hatası da hesap durumunu ele vermesin. Ayrıntı sunucu logunda;
    // kullanıcı aynı genel yanıtı alır ve daha sonra tekrar deneyebilir.
    return accepted();
  } catch (error) {
    res.status(500).json({ status: "Error resending OTP", error: error.message });
  }
});

/**
 * Erişim jetonunu tazeler.
 *
 * Refresh token isteğin GÖVDESİNDEN değil çerezden okunur — panel ona hiç
 * dokunmaz. Gövde yalnızca tarayıcı dışı istemciler (mobil, CLI) için yedek
 * yol olarak destekleniyor.
 *
 * Her tazeleme jetonu döndürür (rotasyon): eski jeton anında iptal olur.
 * İptal edilmiş bir jeton yeniden sunulursa çalınmış kabul edilir ve o
 * girişten türeyen tüm jetonlar düşer — ayrıntı için lib/refresh-tokens.js.
 */
const refreshIpLimiter = rateLimit({ name: "refresh-ip", max: 180, windowSeconds: 900, keyFrom: clientIp });

/**
 * Tailnet oturumu: çerez yok, kimlik her istekte tailscaled'den gelir. Oturum en çok
 * 12 saat sürer (Redis anahtarı + jetondaki tsStart); süresi dolunca kimlik hâlâ
 * eşliyorsa yenisi açılır ve yönetim denetim kaydına ayrı satır düşer.
 */
const tailnetSessionKey = (userId) => `tailnet:session:${userId}`;

async function issueTailnetSession(req, res) {
  const { userId, login } = req.tailnet;
  const user = await getProfile(userId);
  const [roleRow] = user ? await sql`SELECT auth_user_role(${userId}) AS role` : [];
  if (!user || user.status !== "ACTIVE" || roleRow?.role !== "admin") {
    console.warn(`[tailnet] eşlenen kullanıcı yönetici ya da etkin değil: ${login}`);
    return res.status(401).json({ status: "Missing refresh token", code: "NO_REFRESH" });
  }

  const key = tailnetSessionKey(userId);
  let session = JSON.parse((await redisClient.get(key)) || "null");
  if (!session) {
    const fresh = { sid: crypto.randomUUID(), startedAt: Date.now() };
    req.admin = { id: user.id, email: user.email };
    req.authMethod = TAILNET_AUTH_METHOD;
    // Önce denetim kaydı: kayıt yazılamazsa oturum anahtarı hiç oluşmaz (kayıtsız oturum yok).
    await admin.logAdmin(req, "TAILNET_SESSION_STARTED", {
      detail: { login, sessionId: fresh.sid, expiresAt: new Date(fresh.startedAt + TAILNET_SESSION_TTL_SECONDS * 1000).toISOString() },
    });
    if (await redisClient.set(key, JSON.stringify(fresh), { EX: TAILNET_SESSION_TTL_SECONDS, NX: true })) {
      void logLogin(user.id, user.email, { success: true, reason: "TAILSCALE", ...deviceInfoFrom(req) })
        .catch((error) => console.warn(`[auth] tailnet giriş kaydı yazılamadı: ${error.message}`));
    }
    session = JSON.parse((await redisClient.get(key)) || "null");
    if (!session) throw new Error("tailnet oturumu yazılamadı");
  }

  const { token, expiresInSeconds } = issueToken(user, {
    amr: TAILNET_AUTH_METHOD, sid: session.sid, tsStart: session.startedAt,
  });
  return res.json({ status: "Refreshed", token, expiresInSeconds, remembered: false, user: publicUser(user) });
}

/**
 * Refresh çerezinden jeton: eski adlı çerez yalnız geçiş penceresinde ve
 * pencereden önce açılmış oturum için kabul edilir (bkz. cookies.js).
 */
async function refreshTokenFromCookie(req) {
  const cookie = readRefreshCookie(req);
  if (cookie.rejected) return { token: null, rejected: true };
  if (cookie.legacy && !(await legacyCookieSessionAcceptable(cookie.token))) {
    return { token: null, rejected: true };
  }
  return { token: cookie.token, rejected: false };
}

router.post("/refresh-token", refreshIpLimiter, async (req, res) => {
  if (req.tailnet) {
    try {
      return await issueTailnetSession(req, res);
    } catch (error) {
      console.error("[tailnet] oturum açılamadı:", error.message);
      return res.status(503).json({ status: "Authentication temporarily unavailable", code: "AUTH_UNAVAILABLE" });
    }
  }
  const cookie = await refreshTokenFromCookie(req);
  if (cookie.rejected) {
    clearRefreshCookie(res);
    return res.status(401).json({ status: "Invalid or expired refresh token", code: "INVALID_REFRESH" });
  }
  const refreshToken = cookie.token || req.body?.refreshToken;

  if (!refreshToken) {
    return res.status(401).json({ status: "Missing refresh token", code: "NO_REFRESH" });
  }

  try {
    const result = await rotateSession(refreshToken, deviceInfoFrom(req));

    // Örnek Workspace: süresi dolmuş / devre dışı geçici hesap yenileyemez; oturumları da kapanır.
    if (internalMode() && result.user?.id && ![REFRESH_OUTCOME.INVALID, REFRESH_OUTCOME.REUSED].includes(result.outcome)) {
      const blocked = await internalAccountGate.blockedReason(result.user.id);
      if (blocked) {
        clearRefreshCookie(res);
        await revokeAllSessions(result.user.id);
        return res.status(403).json({
          status: blocked === "ACCOUNT_EXPIRED" ? "Account has expired" : "Account is disabled",
          code: blocked,
        });
      }
    }

    switch (result.outcome) {
      case REFRESH_OUTCOME.INVALID:
        clearRefreshCookie(res);
        return res
          .status(401)
          .json({ status: "Invalid or expired refresh token", code: "INVALID_REFRESH" });

      case REFRESH_OUTCOME.REUSED:
        clearRefreshCookie(res);
        return res.status(401).json({
          status: "Refresh token reuse detected. All sessions revoked.",
          code: "REFRESH_REUSED",
        });

      case REFRESH_OUTCOME.INACTIVE:
        clearRefreshCookie(res);
        return res
          .status(403)
          .json({ status: "User is not active", code: result.user.status });

      case REFRESH_OUTCOME.RACE: {
        // Başka bir sekme aynı anda tazeledi; çerez zaten güncel, dokunmuyoruz.
        const { token, expiresInSeconds } = issueToken(result.user);
        return res.json({
          status: "Refreshed",
          token,
          expiresInSeconds,
          user: publicUser(result.user),
        });
      }

      default: {
        setRefreshCookie(res, result.token, {
          remembered: result.remembered,
          ttlSeconds: result.ttlSeconds,
        });
        const { token, expiresInSeconds } = issueToken(result.user);
        return res.json({
          status: "Refreshed",
          token,
          expiresInSeconds,
          remembered: result.remembered,
          user: publicUser(result.user),
        });
      }
    }
  } catch (error) {
    res.status(500).json({ status: "Error refreshing token", error: error.message });
  }
});

/**
 * Çıkış. Yalnızca bu cihazın refresh token'ı düşer; kullanıcının diğer
 * cihazlardaki oturumları etkilenmez.
 *
 * Refresh token ile beraber erişim tokenı da Redis'te kalan ömrü kadar
 * kara listeye alınır. Böylece çalınmış erişim jetonu çıkıştan sonra
 * beklemeden kullanılamaz.
 */
router.post("/logout", async (req, res) => {
  let sessionUserId = null;
  try {
    sessionUserId = await endSession(readRefreshCookie(req).token || req.body?.refreshToken);
  } catch (error) {
    // Çıkış hiçbir koşulda hata dönmemeli: istemci zaten oturumu atıyor.
    console.warn(`[auth] çıkışta hata: ${error.message}`);
  }

  try {
    const header = req.headers.authorization || "";
    const accessToken = header.startsWith("Bearer ") ? header.slice(7) : null;
    const payload = await revokeAccessToken(accessToken);
    const userId = payload?.sub ?? sessionUserId;
    if (userId) {
      // Kullanıcı "çıkış" dediğinde tek cihaz değil, mevcut bütün token
      // aileleri kapatılır. Diğer cihaz ve sekmeler sonraki istekte yeniden
      // girişe yönlenir; yönetim için kalmış geçici onaylar da düşer.
      await Promise.all([
        revokeAllSessions(userId),
        revokeAllAccessTokensForUser(userId),
        redisClient.del(tailnetSessionKey(userId)),
        mfa.revokeUnlock(userId),
        mfa.revokeReauth(userId),
        // Ajan anahtarları ve OAuth bağlantıları çıkışta korunur: çıkış bir
        // ele geçirilme işareti değildir. Şifre sıfırlama/değiştirme, 2FA
        // kapatma ve hesap durumu değişikliğinde iptal edilirler.
      ]);
    }
  } catch (error) {
    // Çıkış yine de tamamlanır: refresh token ve çerez yukarıda zaten
    // temizlenmiştir. Operasyon ekibi için hata görünür kalır.
    console.warn(`[auth] erişim tokenı çıkışta iptal edilemedi: ${error.message}`);
  }

  clearRefreshCookie(res);
  res.json({ status: "Logged out" });
});

/** Kullanıcının açık cihaz oturumları. RLS ile kendi satırlarına sınırlı. */
router.get("/sessions", requireAuth, async (req, res) => {
  try {
    const sessions = await listSessions(req.user.id);
    res.json({ status: "ok", sessions });
  } catch (error) {
    res.status(500).json({ status: "Error listing sessions", error: error.message });
  }
});

router.get("/login-events", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", events: await listLoginEvents(req.user.id, 25) });
  } catch (error) {
    console.error("[auth] giriş geçmişi okunamadı", error);
    res.status(500).json({ status: "Error", code: "LOGIN_EVENTS_UNAVAILABLE" });
  }
});

/** Bir cihazı uzaktan düşürür. */
router.delete("/sessions/:id", requireAuth, async (req, res) => {
  try {
    const revoked = await revokeSessionById(req.user.id, req.params.id);
    if (!revoked) {
      return res.status(404).json({ status: "Session not found", code: "SESSION_NOT_FOUND" });
    }
    res.json({ status: "ok" });
  } catch (error) {
    res.status(500).json({ status: "Error revoking session", error: error.message });
  }
});

/**
 * Oturumu başlatıp yanıtı kurar. Giriş üç ayrı yerden bitebiliyor
 * (doğrudan, 2FA sonrası, zorunlu şifre değişikliği sonrası); üçünde de
 * aynı işi yapmak yerine tek yerde.
 */
async function completeLogin(req, res, account, remember) {
  // Tek giriş noktası: /login, /login/mfa ve /login/change-password
  // buraya düşüyor — üçü için de ayrı ayrı loglamaya gerek kalmıyor.
  const device = deviceInfoFrom(req);
  void logLogin(account.id, account.email, { success: true, ...device })
    .catch((error) => console.warn(`[auth] giriş kaydı yazılamadı: ${error.message}`));

  const { token, expiresInSeconds } = issueToken(account);
  recordServerJourney(account.id, "sign_in");
  const remembered = Boolean(remember);
  const session = await startSession(account.id, { remembered, ...device });
  setRefreshCookie(res, session.token, { remembered, ttlSeconds: session.ttlSeconds });

  // Bildirim SMTP arızasında girişi bloke etmez. Yalnız gerçek başarılı
  // girişte çalışır; refresh-token yenilemeleri yeni e-posta üretmez.
  void sendLoginAlertMail({
    to: account.email,
    name: [account.name, account.surname].filter(Boolean).join(" ") || null,
    signedInAt: new Date(),
    ...device,
    lang: req.body.lang,
    theme: req.body.theme,
  }).catch((error) => {
    console.warn(`[mail] giriş uyarısı gönderilemedi: ${error.message}`);
  });

  const policy = await passwordPolicy(account.id);

  return res.json({
    status: "Login successful",
    token,
    expiresInSeconds,
    remembered,
    // Süre dolmak üzereyse panel uyarı gösterir.
    passwordDaysLeft: policy.daysLeft,
    user: publicUser(account),
  });
}

// --------------------------------------------- iki adımlı doğrulama ---

const mfaIpLimiter = rateLimit({ name: "mfa-ip", max: 15, windowSeconds: 900, keyFrom: clientIp });
const mfaChallengeLimiter = rateLimit({ name: "mfa-challenge", max: 6, windowSeconds: 900, keyFrom: bodyToken("challengeToken") });

/** Girişin ikinci adımı: kod doğruysa oturum burada açılıyor. */
router.post("/login/mfa", tarpitToken("mfa", "challengeToken"), mfaIpLimiter, mfaChallengeLimiter, reqBody(["challengeToken", "code"]), async (req, res) => {
  let mfaAccountId = "";
  try {
    const grant = await mfa.consumeChallenge(req.body.challengeToken);
    const { userId } = grant;
    mfaAccountId = String(userId);
    await mfa.verify(userId, req.body.code);
    if (!await credentialIsCurrent(grant)) {
      throw new mfa.MfaError("CHALLENGE_INVALID", "Doğrulama isteği geçersiz ya da süresi doldu");
    }

    // Bu adımda henüz oturum yok, dolayısıyla RLS bağlamı da yok:
    // kullanıcıyı kimlik doğrulama yüzeyinden okuyoruz.
    const [account] = await sql`SELECT * FROM auth_find_by_id(${userId})`;
    if (!account) return res.status(400).json({ status: "User not found", code: "USER_NOT_FOUND" });

    // Parola adımı ile kod adımı arasında hesap askıya alınmış olabilir.
    if (account.status !== "ACTIVE") {
      return res.status(400).json({ status: "User is not active", code: account.status });
    }

    const policy = await passwordPolicy(account.id);
    if (policy.expired) {
      const challenge = await createChangeChallenge(account.id, grant.credential);
      return res.status(200).json({
        status: "Password change required",
        code: "PASSWORD_CHANGE_REQUIRED",
        reason: policy.mustChange ? "ADMIN_RESET" : "EXPIRED",
        changeToken: challenge.token,
        expiresInSeconds: challenge.expiresInSeconds,
      });
    }

    return completeLogin(req, res, account, req.body.remember);
  } catch (error) {
    if (error instanceof mfa.MfaError) {
      authFail(req, error.code === "MFA_TOO_MANY" ? "locked" : "mfa_failed", error.code, mfaAccountId);
      return res.status(400).json({ status: error.message, code: error.code });
    }
    console.error("[mfa] giriş doğrulaması başarısız:", error);
    res.status(500).json({ status: "Error verifying second factor" });
  }
});

/** Hesap ayarlarındaki 2FA durumu. */
router.get("/mfa", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", ...(await mfa.getState(req.user.id)) });
  } catch (error) {
    res.status(500).json({ status: "Error", error: error.message });
  }
});

/** Kurulum: anahtar ve QR adresi üretir. Henüz etkin değil. */
router.post("/mfa/setup", requireAuth, requireAccountReauth, async (req, res) => {
  try {
    const { secret, uri } = await mfa.startEnrollment(req.user.id, req.user.email);
    res.json({ status: "ok", secret, uri });
  } catch (error) {
    if (error instanceof mfa.MfaError) {
      return res.status(400).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

/** Doğru kod girilince etkinleşir; kurtarma kodları YALNIZCA burada döner. */
router.post("/mfa/enable", requireAuth, reqBody(["code"]), async (req, res) => {
  try {
    const { recoveryCodes } = await mfa.completeEnrollment(req.user.id, req.body.code);
    res.json({ status: "Two-factor enabled", recoveryCodes });
  } catch (error) {
    if (error instanceof mfa.MfaError) {
      return res.status(400).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

/** Kapatmadan önce kod isteniyor; yöneticide veritabanı zaten engelliyor. */
router.post("/mfa/disable", requireAuth, reqBody(["code"]), async (req, res) => {
  try {
    await mfa.verify(req.user.id, req.body.code);
    await mfa.disable(req.user.id);
    // MFA kapanınca parola+MFA ile üretilmiş ajan erişimi artık geçerli güvence taşımaz.
    await revokeAllAgentCredentials(req.user.id);
    res.json({ status: "Two-factor disabled" });
  } catch (error) {
    if (error instanceof mfa.MfaError) {
      return res.status(400).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

// ------------------------------------------------------- şifre sıfırlama ---

const resetRequestIpLimiter = rateLimit({ name: "reset-request-ip", max: 5, windowSeconds: 3600, keyFrom: clientIp });
const resetRequestAccountLimiter = rateLimit({ name: "reset-request-account", max: 2, windowSeconds: 3600, keyFrom: ipAndEmail });
const resetCompleteIpLimiter = rateLimit({ name: "reset-complete-ip", max: 20, windowSeconds: 3600, keyFrom: clientIp });
const resetCompleteTokenLimiter = rateLimit({ name: "reset-complete-token", max: 5, windowSeconds: 3600, keyFrom: bodyToken("token") });

/**
 * Sıfırlama bağlantısı ister.
 *
 * Yanıt HER ZAMAN aynı: adres kayıtlı olsa da olmasa da "gönderildi".
 * Aksi halde bu uç nokta, hangi e-postaların sistemde olduğunu öğrenmek
 * için taranabilirdi.
 */
router.post("/forgot-password", tarpitFloor, authMailIpLimiter, authMailDailyIpLimiter, resetRequestIpLimiter, resetRequestAccountLimiter, reqBody(["email"]), async (req, res) => {
  try {
    await requestReset(req.body.email, { ip: clientIp(req), lang: req.body.lang, theme: req.body.theme });
  } catch (error) {
    // Gönderim hatası da dışarı sızmamalı; kayıtlı olmayan adresle aynı
    // görünmeli. Ama günlüğe düşsün.
    console.error(`[auth] sıfırlama isteği başarısız: ${error.message}`);
  }

  res.json({ status: "If the address is registered, a reset link has been sent." });
});

/** Bağlantıdaki jetonla yeni parolayı yazar. */
router.post("/reset-password", tarpitToken("reset", "token"), resetCompleteIpLimiter, resetCompleteTokenLimiter, reqBody(["token", "password"]), async (req, res) => {
  try {
    await completeReset(req.body.token, req.body.password);
    res.json({ status: "Password updated" });
  } catch (error) {
    if (error instanceof ResetError) {
      if (error.code === "RESET_INVALID") authFail(req, "reset_failed", error.code);
      return res.status(400).json({ status: error.message, code: error.code, minLength: error.minLength });
    }
    console.error("[auth] şifre sıfırlanamadı:", error);
    res.status(500).json({ status: "Error resetting password" });
  }
});

/** Girişte zorunlu şifre değişikliği; bitince oturum açılıyor. */
const changePasswordIpLimiter = rateLimit({ name: "login-change-ip", max: 20, windowSeconds: 3600, keyFrom: clientIp });
const changePasswordTokenLimiter = rateLimit({ name: "login-change-token", max: 5, windowSeconds: 3600, keyFrom: bodyToken("changeToken") });

router.post("/login/change-password", tarpitToken("change-password", "changeToken"), changePasswordIpLimiter, changePasswordTokenLimiter, reqBody(["changeToken", "password"]), async (req, res) => {
  try {
    const { userId, credential } = await consumeChangeChallenge(req.body.changeToken);
    // Workspace: ilk girişten sonra kapatılan ya da süresi dolan hesabın elindeki değişim jetonu şifre
    // koyup oturum alamaz; girişteki kodlarla reddedilir.
    if (internalMode()) {
      const blocked = await internalAccountGate.blockedReason(userId);
      if (blocked) {
        return res.status(403).json({ status: blocked === "ACCOUNT_EXPIRED" ? "Account has expired" : "Account is disabled", code: blocked });
      }
    }
    await forceSetPassword(userId, req.body.password, credential);

    const [account] = await sql`SELECT * FROM auth_find_by_id(${userId})`;
    if (!account) return res.status(400).json({ status: "User not found", code: "USER_NOT_FOUND" });

    if (account.status !== "ACTIVE") {
      return res.status(400).json({ status: "User is not active", code: account.status });
    }
    return completeLogin(req, res, account, req.body.remember);
  } catch (error) {
    if (error instanceof ResetError) {
      if (error.code === "CHALLENGE_INVALID") authFail(req, "reset_failed", error.code);
      return res.status(400).json({ status: error.message, code: error.code, minLength: error.minLength });
    }
    console.error("[auth] zorunlu şifre değişikliği başarısız:", error);
    res.status(500).json({ status: "Error" });
  }
});

/** Oturum içinden şifre değiştirme — mevcut şifre isteniyor. */
router.post("/change-password", requireAuth, reqBody(["currentPassword", "password"]), async (req, res) => {
  try {
    await changePassword(req.user.id, req.body.currentPassword, req.body.password);
    // Bu oturum da düştü; panel yeniden giriş isteyecek.
    clearRefreshCookie(res);
    res.json({ status: "Password changed" });
  } catch (error) {
    if (error instanceof ResetError) {
      return res.status(400).json({ status: error.message, code: error.code, minLength: error.minLength });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

// Veritabanı parolası/oturumu gibi sır erişimleri, kısa ömürlü access tokena
// ek olarak yakın zamanda girilmiş hesap parolasını (ve açıksa MFA'yı) ister.
const accountReauthLimiter = rateLimit({
  // Admins frequently authorize several independent secret/environment
  // changes in one session. Keep a finite ceiling while leaving customer
  // brute-force limits unchanged.
  name: "account-reauth", max: (req) => req.user?.role === "admin" ? 30 : 10, windowSeconds: 900,
  keyFrom: (req) => `${req.user.id}:${clientIp(req)}`,
});
const ACCOUNT_REAUTH_PATH = /^(?:\/mfa\/setup|\/me|\/me\/access-tokens|\/assistant-tokens(?:\/[^/?#]+)?|\/oauth\/authorize\/approve|\/approvals\/[^/?#]+\/approve|\/(?:github|gitlab|gitea)|\/services\/[^/?#]+(?:\/cancel)?|\/deployments\/[^/?#]+(?:\/(?:logs|sensitive-logs|workspace|builds\/[^/?#]+|log-archive(?:\/\d{4}-\d\d-\d\d)?)|\/envs(?:\/bulk|\/[^/?#]+)?|\/backups\/(?:config\/[0-9a-f-]{36}\/restore|volumes\/restore))?|\/(?:database-connections\/[^/?#]+\/session|managed-databases\/[^/?#]+\/(?:dump|restore|connection|session|mongo-session|redis-session|compass|explorer|logs|backups\/[A-Za-z0-9_-]{8,64}\/restore)))$/;

function canonicalSensitiveReadScope(method, path) {
  if (String(method).toUpperCase() !== "GET") return null;
  if (/^\/managed-databases\/[^/?#]+\/logs$/.test(String(path))) return String(path);
  const match = String(path).match(/^\/deployments\/([^/?#]+)\/(?:logs|builds\/[^/?#]+|log-archive(?:\/\d{4}-\d\d-\d\d)?)$/);
  return match ? `/deployments/${match[1]}/sensitive-logs` : null;
}

function normalizeRequestedScope(body, { adminAction = false } = {}) {
  const method = String(body?.method || "").toUpperCase();
  const path = String(body?.path || "");
  const methods = adminAction
    ? new Set(["POST", "PUT", "PATCH", "DELETE"])
    : new Set(["GET", "POST", "PATCH", "DELETE"]);
  const allowedPath = adminAction
    ? path.startsWith("/admin/") && path !== "/admin/reauth"
    : ACCOUNT_REAUTH_PATH.test(path);
  if (!methods.has(method) || !allowedPath || path.length > 500 || /[?#\r\n]/.test(path)) {
    throw new ResetError("REAUTH_SCOPE_INVALID", "Geçersiz işlem hedefi");
  }
  const sensitiveReadPath = canonicalSensitiveReadScope(method, path);
  return { method, path: sensitiveReadPath || path, reusable: Boolean(sensitiveReadPath) };
}

router.post(
  "/account/reauth",
  requireAuth,
  tarpitUser("account-reauth"),
  accountReauthLimiter,
  reqBody(["password", "method", "path"]),
  async (req, res) => {
    try {
      if (!await verifyCurrentPassword(req.user.id, req.body.password)) {
        return res.status(400).json({ status: "Wrong password", code: "WRONG_PASSWORD" });
      }

      const state = await mfa.getState(req.user.id);
      const mfaVerified = !internalMode() && state.enabled;
      let mfaResult = null;
      if (mfaVerified) {
        if (!req.body.code) {
          return res.status(400).json({ status: "Authenticator code required", code: "MFA_INVALID" });
        }
        mfaResult = await mfa.verify(req.user.id, req.body.code);
      }

      const scope = normalizeRequestedScope(req.body);
      const grant = scope.reusable
        ? await mfa.grantAccountReadReauth(req.user.id, scope.method, scope.path)
        : await mfa.grantAccountReauth(req.user.id, scope.method, scope.path);
      const adminUnlock = await unlockAfterAccountReauth(req.user.id, {
        mfaVerified, requested: req.body.unlockAdmin === true,
      }, {
        roleOf: async (userId) => (await sql`SELECT auth_user_role(${userId})`)[0]?.auth_user_role,
        internalMode,
        grantUnlock: (userId) => mfa.grantUnlock(userId),
        revokeUnlock: (userId) => mfa.revokeUnlock(userId),
        audit: () => {
          req.admin = { id: req.user.id };
          return admin.logAdmin(req, "ADMIN_UNLOCK", { detail: { method: mfaResult?.method, via: "ACCOUNT_REAUTH" } });
        },
      });
      const window = isWindowIntent(scope.method, scope.path)
        ? await mfa.grantAccountWindow(req.user.id, req.authJti)
        : null;
      res.json({
        status: "ok", mfaRequired: state.enabled, reusable: scope.reusable, ...grant,
        ...(window ? { window } : {}),
        ...(adminUnlock ? { adminUnlock } : {}),
      });
    } catch (error) {
      if (error instanceof mfa.MfaError || error instanceof ResetError) {
        return res.status(400).json({ status: error.message, code: error.code });
      }
      console.error("[auth] hesap yeniden doğrulaması başarısız:", error);
      res.status(500).json({ status: "Error", code: "REAUTH_UNAVAILABLE" });
    }
  },
);

async function requireAccountReauth(req, res, next) {
  // Kişisel erişim anahtarı (PAT) etkileşimsizdir: kapsamı, oturum açıkken kullanıcı
  // tarafından bilinçli verilmiştir ve izin listesiyle sınırlıdır. Yeniden doğrulama
  // (parola/MFA) başlığı ajanlar için üretilemez; yönetici hesapları zaten
  // requirePrivilegedAccountUnlock ile ayrıca kilitlidir.
  if (req.pat) return next();
  // Tailnet oturumu: kimlik her istekte tailscaled'den doğrulanır; parola penceresi açılmaz.
  if (isTailnetSession(req)) return next();
  try {
    const scope = admin.actionScope(req);
    const sensitiveReadPath = canonicalSensitiveReadScope(scope.method, scope.path);
    // Açık pencere içinde yalnız izinli (düşük/orta riskli) niyetler başlıksız geçer;
    // denetim kaydı rota işleyicilerinde olduğu gibi sürer.
    if (isWindowIntent(scope.method, scope.path) && await mfa.getAccountWindow(req.user.id, req.authJti)) {
      return next();
    }
    const accepted = sensitiveReadPath
      ? await mfa.checkAccountReadReauth(
          req.user.id,
          req.headers["x-account-reauth"],
          scope.method,
          sensitiveReadPath,
        )
      : await mfa.consumeAccountReauth(
          req.user.id,
          req.headers["x-account-reauth"],
          scope.method,
          scope.path,
        );
    if (accepted) return next();
    return res.status(401).json({
      status: "Recent account verification required",
      code: "ACCOUNT_REAUTH_REQUIRED",
    });
  } catch (error) {
    console.error("[auth] hesap onayı doğrulanamadı:", error.message);
    return res.status(503).json({ status: "Authorization unavailable", code: "AUTHORIZATION_UNAVAILABLE" });
  }
}

// Asistan jetonu yönetimi: oturum + tek kullanımlık hesap yeniden doğrulaması.
router.use("/assistant-tokens", makeAssistantTokenRouter({
  store: assistantTokenStore,
  requireAuth,
  requireAccountReauth,
  readLimiter: rateLimit({ name: "assistant-token-read", max: 30, windowSeconds: 600, keyFrom: (req) => req.user.id }),
  writeLimiter: rateLimit({ name: "assistant-token-write", max: 20, windowSeconds: 3600, keyFrom: (req) => req.user.id }),
}));

// Veyra "ask" proxy'si: oturum + Origin politikası bu yolda da geçerli (genel CORS ara katmanı). Kapalıyken yalnız 503/{enabled:false}.
router.use("/assistant", makeVeyraAskRouter({
  config: veyraConfig,
  requireAuth,
  limiters: buildVeyraLimiters(rateLimit),
  streamGate: makeStreamGate({ redis: redisClient, ttlMs: VEYRA_TIMEOUT_MS + 30_000 }),
  tokens: makeInternalTokenProvider({ store: assistantTokenStore }),
}));

/** Şifre politikası durumu ve kullanıcı tercihi. */
router.get("/password-policy", requireAuth, async (req, res) => {
  try {
    const policy = await passwordPolicy(req.user.id);
    res.json({
      status: "ok",
      ...policy,
      maxAgeDays: PASSWORD_MAX_AGE_DAYS,
      hardMaxAgeDays: PASSWORD_HARD_MAX_AGE_DAYS,
      permanent: internalMode(),
      minLength: await minLengthForUser(req.user.id),
    });
  } catch (error) {
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.post("/password-policy", requireAuth, async (req, res) => {
  try {
    await setExpiryPolicy(req.user.id, req.body?.enabled === true, req.body?.days);
    res.json({ status: "ok" });
  } catch (error) {
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.get("/security-notices", requireAuth, rateLimit({
  name: "customer-security-notices", max: 30, windowSeconds: 60, keyFrom: req => req.user.id,
}), async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const notices = await withUser(req.user.id, tx => tx`
      SELECT d.id AS "deploymentId", d.name AS "deploymentName", n.state,
             n.rule_code AS "ruleCode", n.notice_kind AS "kind",
             n.detected_at AS "detectedAt", n.updated_at AS "updatedAt",
             CASE WHEN n.advisory_reviewed_at >= n.detected_at THEN
               jsonb_build_object('cve', n.advisory_cve, 'component', n.advisory_component,
                                  'fixedVersion', n.advisory_fixed_version)
             END AS advisory
      FROM deployment_security_notices n
      JOIN deployments d ON d.id = n.deployment_id
      WHERE d.user_id = ${req.user.id}
        AND (n.state <> 'RESOLVED' OR n.updated_at > now() - interval '7 days')
      ORDER BY (n.state = 'RESOLVED'), n.updated_at DESC, d.id
      LIMIT 20`);
    res.json({
      notices: notices.map((n) => n.kind === "POLICY_STOP" ? {
        ...n,
        message: `This project was stopped because it appears to contain ${plainRuleName(n.ruleCode)}. Your account stays active. If you think this is a mistake, open a support ticket from the panel and we will review it.`,
        appeal: "SUPPORT_TICKET",
      } : n),
    });
  } catch {
    res.status(503).json({ code: "SECURITY_NOTICES_UNAVAILABLE" });
  }
});

router.get("/resource-usage", requireAuth, rateLimit({name:"customer-resources",max:60,windowSeconds:60,keyFrom:req=>req.user.id}), async(req,res)=>{
  res.set("Cache-Control","no-store");
  try{res.json({report:await customerResourceUsage(req.user.id,String(req.query.range||"24h"))});}
  catch(error){sendResourceMonitorFailure(res,error);}
});

/**
 * Kaynak izleme (Sentinel örnekleri) arızası: neden API günlüğüne ve yönetici e-postasındaki nota gider (res.locals üzerinden,
 * bkz. res.json sarmalayıcısı); müşteriye yalnız hata kodu döner. Son 6 saatte hiç örnek yoksa
 * (NO_RECENT_DATA) ya da veritabanı okunamazsa buraya gelinir.
 */
function sendResourceMonitorFailure(res, error, extra = {}) {
  const failure = resourceMonitorFailure(error);
  if (failure.status >= 500) {
    console.error(`[resources] izleme raporu verilemedi: ${error?.reason || error?.message}`);
    res.locals.adminAlertNote = failure.note;
  }
  return res.status(failure.status).json({ ...extra, code: failure.code });
}

// Ağır raporlar: veritabanında onlarca saniye sürüyor; 5 dk önbellek + tek uçuş (src/lib/report-cache.js).
// 5 dk'dan eski değer bir haftaya kadar (süreç belleğinden) anında döner ve arka planda yenilenir (refreshing: true).
// Panelin sunduğu gün seçenekleri ayrıca Redis'e şifreli ve 24 saat süreli yazılır (src/lib/report-cache-store.js):
// dağıtımdan sonraki ilk açılış da beklemez. Rapor IP/e-posta içerdiği için Redis süresi kısa tutulur.
// ?fresh=1 elle yenileme içindir.
const ADMIN_REPORT_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const ADMIN_REPORT_PERSIST_SECONDS = 24 * 60 * 60;
const ADMIN_REPORT_PERSISTED_KEY = /^(audience|growth):(7|14|30|90)$/;
const ADMIN_REPORT_WARMUP_DELAY_MS = 20_000;
const ADMIN_REPORT_WARMUP_DAYS = 30;
const adminReportCache = createReportCache({
  staleMs: ADMIN_REPORT_STALE_MS,
  persist: createReportCacheStore({
    redis: redisClient, seal: encrypt, open: decrypt, ttlSeconds: ADMIN_REPORT_PERSIST_SECONDS,
    allow: (key) => ADMIN_REPORT_PERSISTED_KEY.test(key),
  }),
});
// Açılışta varsayılan (30 gün) raporları önceden hesaplar; dağıtımdan sonraki ilk açılış beklemesin (src/lib/report-warmup.js).
const adminReportWarmup = createReportWarmup({
  store: redisClient,
  cache: adminReportCache,
  reports: [
    { key: `audience:${ADMIN_REPORT_WARMUP_DAYS}`, load: (adminId) => admin.audienceReport(adminId, ADMIN_REPORT_WARMUP_DAYS) },
    { key: `growth:${ADMIN_REPORT_WARMUP_DAYS}`, load: (adminId) => growthReport(ADMIN_REPORT_WARMUP_DAYS, adminId) },
  ],
});
function scheduleAdminReportWarmup() {
  setTimeout(() => void adminReportWarmup.warm(), ADMIN_REPORT_WARMUP_DELAY_MS).unref();
}

/** Public campaign capacity; contains no customer identity. */
router.get("/design-partner-pilot", async (_req, res) => {
  try {
    res.json({ status: "ok", pilot: await admin.designPartnerPilotStatus() });
  } catch (error) {
    res.status(500).json({ status: "Error", code: "PILOT_STATUS_FAILED" });
  }
});

router.post("/design-partner-pilot/claim", requireAuth, reqBody(["projectName", "repoUrl"]), async (req, res) => {
  try {
    const purchaseProfile = await getBillingProfile(req.user.id);
    assertPurchaseProfileComplete(purchaseProfile);
    const result = await admin.grantDesignPartnerPilot(req.user.id, req.user.id, {
      projectName: String(req.body.projectName || "").trim(),
      repoUrl: String(req.body.repoUrl || "").trim(),
      stack: req.body.stack == null ? null : String(req.body.stack).trim(),
      targetLaunchDate: req.body.targetLaunchDate || null,
    });
    res.status(201).json({ status: "Design partner pilot started", ...result });
  } catch (error) {
    if (error instanceof ProfileError && error.code === "PURCHASE_PROFILE_INCOMPLETE") {
      return res.status(400).json({ status: error.message, code: error.code, missingFields: error.missingFields });
    }
    const code = String(error.message || "PILOT_CLAIM_FAILED").split("\n", 1)[0];
    const known = new Set(["VERIFIED_ACTIVE_CUSTOMER_REQUIRED", "GITHUB_CONNECTION_REQUIRED", "FIRST_SERVICE_REQUIRED", "PILOT_ALREADY_GRANTED", "PILOT_FULL", "INVALID_PROJECT_NAME", "INVALID_GITHUB_REPOSITORY", "INVALID_STACK", "PILOT_PLAN_UNAVAILABLE"]);
    res.status(code === "PILOT_FULL" ? 409 : 400).json({ status: "Pilot could not be started", code: known.has(code) ? code : "PILOT_CLAIM_FAILED" });
  }
});

// ------------------------------------------------ Örnek Workspace: yönetici geçici hesapları + pm2 ---

/** Internal dışı kurulumlarda bu uçlar hiç yokmuş gibi 404 döner (yönetici denetiminden ÖNCE). */
const internalModeOnly = (_req, res, next) => (internalMode() ? next() : res.status(404).json({ status: "Not found" }));

/** Internal kipinde dış ağ erişimini değiştirebilecek TÜM kullanıcı yolları: yalnız yöneticinin /admin uçları yapar. */
const publicExposureAdminOnly = makePublicExposureAdminOnly(internalMode);

// pm2 köprüleri (birden çok makine; pm2 süreçleri + Windows servisleri). `host` yapılandırılmış köprü kimliği
// (verilmezse ilk köprü). Yazma ve günlük okuma denetim kaydına makine, tür, ad ve eylemle yazılır.
const bridgeItemOwners = makeBridgeItemOwners({ sql, withUser });

// Kullanıcı tarafı: yalnız kendisine atanmış öğeler. Sahip olmayan için 404; eylemler hız sınırlı ve kullanıcı etkinlik kaydına yazılır.
const hostServiceActionLimiter = rateLimit({
  name: "host-service-action", max: (req) => req.user?.role === "admin" ? 120 : 30, windowSeconds: 600,
  keyFrom: (req) => req.user.id,
});

router.get("/my/host-services", internalModeOnly, requireAuth, async (req, res) => {
  try {
    return res.json(await bridgeItemOwners.userList(req.user.id));
  } catch (error) { return pm2ErrorResponse(res, error); }
});

router.post("/my/host-services/action", internalModeOnly, requireAuth, hostServiceActionLimiter, async (req, res) => {
  const body = req.body ?? {};
  req.activityAction = "HOST_SERVICE_ACTION";
  req.activityTarget = { type: "host_service", id: [body.host, body.kind, body.name, body.action].map((part) => String(part ?? "").slice(0, 80)).join("/") };
  try {
    return res.json(await bridgeItemOwners.userAction(req.user.id, { host: body.host, kind: body.kind, name: body.name, action: body.action }));
  } catch (error) { return pm2ErrorResponse(res, error); }
});

router.get("/my/host-services/logs", internalModeOnly, requireAuth, async (req, res) => {
  try {
    return res.json(await bridgeItemOwners.userLogs(req.user.id, { host: req.query.host, kind: req.query.kind, name: req.query.name, lines: req.query.lines }));
  } catch (error) { return pm2ErrorResponse(res, error); }
});

/** Tüm müşterilerin hizmetleri: kim, ne zaman, hangi paketi almış. */
// Herkese açık abonelikten çıkış: imzalı bağlantı (HMAC) olmadan işlem yapılmaz.
// RFC 8058 tek tık için POST; e/t sorgu dizgesinde gelir.
const newsletterUnsubscribeLimiter = rateLimit({ name: "newsletter-unsubscribe", max: 30, windowSeconds: 3600, keyFrom: clientIp });
router.post("/newsletter/unsubscribe", newsletterUnsubscribeLimiter, async (req, res) => {
  const email = normalizeNewsletterEmail(req.query.e ?? req.body?.email);
  const token = String(req.query.t ?? req.body?.token ?? "");
  if (!email || !verifyUnsubscribeToken(email, token, process.env.SESSION_SECRET)) {
    return res.status(400).json({ status: "Invalid unsubscribe link", code: "UNSUBSCRIBE_INVALID" });
  }
  await newsletter.unsubscribe(email);
  return res.json({ status: "Unsubscribed" });
});

const uuidParam = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
newsletter.setCampaignLockClient(redisClient);

// ------------------------------------------------------ katalog ve hizmetler ---

/**
 * Ürün kataloğu. Herkese açık — fiyatlar zaten pazarlama sayfasında.
 * Panelin satın alma ekranı tutarları BURADAN okumalı ki gösterilen fiyatla
 * kesilen fatura aynı olsun.
 */
router.get("/plans", async (req, res) => {
  try {
    const publicCategories = new Set(["shared", "container", "vps", "vds", "domain"]);
    const category = req.query.category ? String(req.query.category).toLowerCase() : null;
    if (category && !publicCategories.has(category)) {
      return res.status(400).json({ status: "Invalid plan category", code: "INVALID_CATEGORY" });
    }
    // Pasif paketler yalnızca belirli bir kategori vitrini istendiğinde
    // gösterilebilir. Sipariş ucu yine `active=true` şartıyla plan bulur;
    // yani vitrindeki “Yakında” kartı API çağrısı değiştirilerek satın alınamaz.
    const includeUnavailable = Boolean(category && req.query.includeUnavailable === "true");
    const [plans, dbFounderOffer, paddleFounderOffer] = await Promise.all([
      listPlans({
        category,
        includeUnavailable,
        currency: String(req.query.currency || "TRY").toUpperCase(),
      }),
      founderOfferStatus(),
      getPaddleFounderOffer().catch(() => null),
    ]);
    // Kurucu indirimi kapalıyken (Paddle'da pasif/checkout'a kapalı) kontenjan ve yüzde 0 döner.
    const founderOffer = paddleFounderOffer?.source === "paddle"
      ? {
          total: paddleFounderOffer.total,
          claimed: paddleFounderOffer.claimed,
          remaining: paddleFounderOffer.active ? paddleFounderOffer.remaining : 0,
          discount_percent: paddleFounderOffer.active ? String(paddleFounderOffer.discountPercent) : "0",
        }
      : dbFounderOffer;
    res.json({ status: "ok", plans, founderOffer });
  } catch (error) {
    if(error instanceof OrderError) return res.status(400).json({code:error.code});
    res.status(500).json({ status: "Error listing plans", error: error.message });
  }
});

/** Kullanıcının hizmetleri. Satırları RLS sınırlıyor. */
// Resolve only an authorized resource owner; authentication/MFA/audit keep the real actor.
router.use(makeSharedServiceMiddleware({authenticate:requireAuth,resolve:async(actor,kind,id,method)=>{
 const [row]=await withUser(actor,tx=>tx`SELECT shared_resource_owner(${kind},${id}::uuid,${method}) AS owner`);
 if(row?.owner||kind!=='deployments')return row?.owner??null;
 // Proje paylaşımı (migration 208): sahip + rol; rol denetimi ara katmanda yapılır.
 const [share]=await withUser(actor,tx=>tx`SELECT owner,role FROM deployment_share_access(${id}::uuid,${method})`);
 return share?.owner?{owner:share.owner,role:share.role}:null;
}}));

// Derinlemesine savunma: erişim jetonu rota eşleşmesinden sonra da yalnız KENDİ kaynak kimliğine dokunabilir.
const resolveSharedOwner = async (actor, kind, id, method) => {
 const [row]=await withUser(actor,tx=>tx`SELECT shared_resource_owner(${kind},${id}::uuid,${method}) AS owner`);
 return row?.owner??null;
};
const tokenResourceGuard = makeTokenResourceGuard({ authenticate: requireAuth, resolve: resolveSharedOwner });
router.param("id", tokenResourceGuard);
router.param("deploymentId", tokenResourceGuard);

// Proje paylaşımı (migration 208, docs/ops/deployment-sharing.md). Paylaşımı yalnız proje sahibi
// yönetir; SQL işlevleri sahipliği gerçek aktörle yeniden denetler.
const shareLimiter=rateLimit({name:"deployment-share",max:30,windowSeconds:60,keyFrom:req=>req.user.id});
const SHARE_GRANT_ERRORS={NOT_OWNER:[404,"RESOURCE_NOT_FOUND"],USER_NOT_FOUND:[404,"SHARE_USER_NOT_FOUND"],SELF:[400,"SHARE_SELF"],INVALID_ROLE:[400,"SHARE_INVALID_ROLE"],LIMIT:[409,"SHARE_LIMIT"]};
const isProjectOwner=req=>resourceUserId(req)===req.user.id&&!req.deploymentShareRole;
router.get("/shared-deployments",requireAuth,async(req,res)=>{
  try{
    const rows=await withUser(req.user.id,tx=>tx`SELECT * FROM deployment_shares_for_me()`);
    res.json({status:"ok",deployments:rows.map(r=>({id:r.id,name:r.name,status:r.status,domain:r.domain,role:r.role,ownerEmail:r.owner_email,sharedAt:r.shared_at}))});
  }catch{res.status(503).json({code:"SHARE_UNAVAILABLE"});}
});
router.get("/deployments/:id/access",requireAuth,(req,res)=>{
  const role=req.deploymentShareRole||(resourceUserId(req)===req.user.id?"OWNER":"MANAGER");
  res.json({status:"ok",...shareCapabilities(role)});
});
router.get("/deployments/:id/shares",requireAuth,async(req,res)=>{
  if(!isProjectOwner(req))return res.status(403).json({code:"SHARE_OWNER_ONLY"});
  try{
    const rows=await withUser(req.user.id,tx=>tx`SELECT * FROM deployment_share_list(${req.params.id}::uuid)`);
    res.json({status:"ok",shares:rows.map(r=>({userId:r.user_id,email:r.email,name:r.name,role:r.role,createdAt:r.created_at,updatedAt:r.updated_at}))});
  }catch{res.status(503).json({code:"SHARE_UNAVAILABLE"});}
});
router.put("/deployments/:id/shares",requireAuth,requirePrivilegedAccountUnlock,shareLimiter,async(req,res)=>{
  if(!isProjectOwner(req))return res.status(403).json({code:"SHARE_OWNER_ONLY"});
  const email=typeof req.body?.email==="string"?req.body.email.trim():"";
  const role=req.body?.role;
  if(!email||email.length>254||!email.includes("@"))return res.status(400).json({code:"SHARE_INVALID_EMAIL"});
  if(!SHARE_ROLES.includes(role))return res.status(400).json({code:"SHARE_INVALID_ROLE"});
  try{
    const [row]=await withUser(req.user.id,tx=>tx`SELECT deployment_share_grant(${req.params.id}::uuid,${email},${role}) AS result`);
    const result=row?.result;
    if(result==="OK")return res.json({status:"ok"});
    const [status,code]=SHARE_GRANT_ERRORS[result]||[503,"SHARE_UNAVAILABLE"];
    res.status(status).json({code});
  }catch{res.status(503).json({code:"SHARE_UNAVAILABLE"});}
});
// Paylaşılan kişi kendi erişimini bırakır (rol politikası tüm rollere yalnız bu yolu açar).
router.delete("/deployments/:id/shares/me",requireAuth,shareLimiter,async(req,res)=>{
  try{
    const [row]=await withUser(req.user.id,tx=>tx`SELECT deployment_share_revoke(${req.params.id}::uuid,${req.user.id}::uuid) AS removed`);
    if(!row?.removed)return res.status(404).json({code:"SHARE_NOT_FOUND"});
    res.json({status:"ok"});
  }catch{res.status(503).json({code:"SHARE_UNAVAILABLE"});}
});
router.delete("/deployments/:id/shares/:userId",requireAuth,requirePrivilegedAccountUnlock,shareLimiter,async(req,res)=>{
  if(!isProjectOwner(req))return res.status(403).json({code:"SHARE_OWNER_ONLY"});
  if(!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(req.params.userId))return res.status(400).json({code:"INVALID_RESOURCE_ID"});
  try{
    const [row]=await withUser(req.user.id,tx=>tx`SELECT deployment_share_revoke(${req.params.id}::uuid,${req.params.userId}::uuid) AS removed`);
    if(!row?.removed)return res.status(404).json({code:"SHARE_NOT_FOUND"});
    res.json({status:"ok"});
  }catch{res.status(503).json({code:"SHARE_UNAVAILABLE"});}
});

router.get("/services", requireAuth, async (req, res) => {
  try {
    const services = await listServices(req.user.id);
    // PAT yalnız token sahibinin kendi projelerini görür (collaborator hizmetleri hariç; yalnız Internal kipinde dahil).
    res.json({ status: "ok", services: req.pat ? (patSeesSharedServices(req) ? services : services.filter((s) => s.user_id === req.user.id)).map(publicServiceRow) : services });
  } catch (error) {
    console.error("[services] liste yüklenemedi:", error);
    res.status(500).json({ status: "Error listing services", code: "SERVICES_LIST_FAILED" });
  }
});

const trialUserLimiter = rateLimit({
  name: "trial-user",
  max: 5,
  windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
const trialIpLimiter = rateLimit({
  name: "trial-ip",
  max: 10,
  windowSeconds: 24 * 3600,
  keyFrom: clientIp,
});

/**
 * Panelde "ücretsiz deneme başlat" düğmesini göstermeden önceki kontrol.
 *
 * BİLİNÇLİ OLARAK `/services/:id`'DEN ÖNCE TANIMLI: Express ilk eşleşen
 * rotayı kullanır; bu satır aşağıdaki `/services/:id`'den sonra gelseydi
 * "trial" bir UUID olmadığı için `:id` parametresine düşer ve veritabanı
 * "invalid input syntax for type uuid" hatası verirdi.
 */
router.get("/services/trial", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", claimed: await hasClaimedTrial(req.user.id) });
  } catch (error) {
    console.error("[trial] durum okunamadı:", error);
    res.status(500).json({ status: "Error loading trial status", code: "TRIAL_STATUS_FAILED" });
  }
});

/**
 * 14 günlük ücretsiz deneme açar.
 *
 * Deneme gerçek bir hizmet açtığından ücretli siparişle aynı kimlik ve
 * iletişim profili denetimine tabidir. Bunun yanında oturum, hız sınırı,
 * geçici e-posta engeli, e-posta kanonikleştirme ve kalıcı tek-hak kaydı
 * kötüye kullanımı sınırlar.
 */
router.post("/services/trial", requireAuth, trialIpLimiter, trialUserLimiter, reqBody(["planId"]), async (req, res) => {
  try {
    const purchaseProfile = await getBillingProfile(req.user.id);
    assertPurchaseProfileComplete(purchaseProfile);
    const service = await createTrialService(req.user.id, req.user.email, {
      planId: req.body.planId,
      label: req.body.label ?? null,
      risk: trialRiskContext({ ip: clientIp(req), userAgent: req.get("user-agent") }),
    });
    void recordMarketingEvent(req.user.id, "trial_started", service.id);
    recordServerJourney(req.user.id, "service_creation");
    const plan = await findPlan(service.plan_id);
    void sendAdminTrialStartedMail({
      user: req.user,
      service,
      planName: plan?.name?.tr ?? service.plan_id,
      trialEndsAt: service.period_ends_at,
    }).catch((error) => {
      console.warn(`[mail] deneme başlangıcı yönetici bildirimi gönderilemedi: ${error.message}`);
    });
    res.status(201).json({ status: "Trial started", service });
  } catch (error) {
    if (error instanceof ProfileError && error.code === "PURCHASE_PROFILE_INCOMPLETE") {
      return res.status(400).json({
        status: error.message,
        code: error.code,
        missingFields: error.missingFields,
      });
    }
    if (error instanceof TrialError) {
      return res.status(400).json({ status: error.message, code: error.code });
    }
    console.error("[trial] başlatılamadı:", error);
    res.status(500).json({ status: "Error starting trial", error: error.message });
  }
});

// Ücretsiz plan: aynı /24'ten günde en fazla FREE_PLAN_IP24_DAILY_LIMIT (varsayılan 5) talep; bot çiftlikleri için.
const freePlanIpPrefixLimiter = rateLimit({ name: "free-plan-ip24", max: () => freePlanIpPrefixLimit(), windowSeconds: 24 * 3600, keyFrom: (req) => ipPrefix(clientIp(req)) });
router.post("/services/free", requireAuth, freePlanGuard, freePlanIpPrefixLimiter, trialIpLimiter, trialUserLimiter, async (req, res) => {
  try {
    const acceptance = readLegalAcceptance(req,res,"SERVICE_FREE");
    if (!acceptance) return;
    if (req.body?.label != null && typeof req.body.label !== "string") return res.status(400).json({code:"INVALID_LABEL"});
    const label = req.body?.label?.trim() ?? null;
    const service = await createFreeService(req.user.id, label, acceptance);
    res.status(201).json({ status: "Free plan ready", service });
  } catch (error) {
    const code = String(error.message || "FREE_PLAN_FAILED").split("\n", 1)[0];
    if (["FREE_EMAIL_REQUIRED", "FREE_PLAN_UNAVAILABLE", "INVALID_LABEL"].includes(code)) return res.status(code === "FREE_EMAIL_REQUIRED" ? 403 : 400).json({status:code,code});
    console.error("[free-plan] activation failed:", error.message);
    res.status(500).json({ status: "Free plan unavailable", code: "FREE_PLAN_UNAVAILABLE" });
  }
});

router.get("/services/:id", requireAuth, async (req, res) => {
  try {
    const service = await findService(resourceUserId(req), req.params.id);
    if (!service) {
      return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    }
    const deployments = await listDeployments(resourceUserId(req), service.id);
    res.json({ status: "ok", service, deployments: stripInternalDeploymentFields(req.pat && !patSeesSharedServices(req) ? ownDeploymentsOnly(deployments, req.user.id) : deployments) });
  } catch (error) {
    res.status(500).json({ status: "Error loading service", error: error.message });
  }
});

/**
 * Sipariş. Gövdede fiyat KABUL EDİLMEZ; yalnızca hangi paketin istendiği
 * gelir, tutar plandan okunur.
 */
const serviceOrderLimiter = rateLimit({
  name: "service-order", max: 6, windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});

/**
 * Normal müşterinin kendi kaynak akışını değiştirmez. Ancak aynı uçları
 * kullanan admin hesabında ücretsiz/sınırsız hizmet bulunduğu için yalnız
 * erişim jetonu yeterli sayılmaz; 30 dakikalık admin kilidi de açık olmalı.
 */
async function requirePrivilegedAccountUnlock(req, res, next) {
  // PAT: oluşturma parola + MFA yeniden doğrulaması gerektirdi; yalnız token sahibinin KENDİ
  // kaynağında geçer (paylaşım katmanı başkasının kaynağını PAT için zaten 404'ler).
  if (req.pat && resourceUserId(req) === req.user.id) return next();
  try {
    // Rol yalnız bu istek için bellekte tutulur; zincirde birden çok kez
    // çağrılırsa tek sorgu yeter. İstekler arası önbellek yok.
    if (req.privilegedRole === undefined) {
      const [{ auth_user_role: found }] = await sql`SELECT auth_user_role(${req.user.id})`;
      req.privilegedRole = found ?? null;
    }
    const role = req.privilegedRole;
    if (role !== "admin") return next();
    if (internalMode() || isTailnetSession(req)) return next();
    if (await mfa.checkUnlock(req.user.id, req.headers["x-admin-unlock"])) return next();
    return res.status(403).json({
      status: "Admin account must unlock the management area first",
      code: "ADMIN_UNLOCK_REQUIRED",
    });
  } catch (error) {
    console.error("[security] ayrıcalıklı hesap kilidi doğrulanamadı:", error.message);
    return res.status(503).json({ status: "Authorization unavailable", code: "AUTHORIZATION_UNAVAILABLE" });
  }
}

router.post("/services/internal-project", requireAuth, serviceOrderLimiter, reqBody(["planId", "label"]), async (req, res) => {
  if (!internalMode()) return res.sendStatus(404);
  try {
    const service = await createInternalProject(req.user.id, req.body);
    recordServerJourney(req.user.id, "service_creation");
    const current = (await findService(resourceUserId(req), service.id)) ?? service;
    return res.status(201).json({ status: "Project created", service: current });
  } catch (error) {
    if (error instanceof OrderError) return res.status(400).json({ status: error.message, code: error.code });
    console.error("[internal] proje oluşturulamadı:", error.message);
    return res.status(500).json({ status: "Project creation failed", code: "PROJECT_CREATE_FAILED" });
  }
});

router.post("/services", requireAuth, requirePrivilegedAccountUnlock, serviceOrderLimiter, reqBody(["planId"]), async (req, res) => {
  const { planId, billingCycle, label } = req.body;

  try {
    const acceptance = internalMode() ? null : readLegalAcceptance(req,res,"SERVICE_PAID");
    if (!internalMode() && !acceptance) return;
    // Kayıt için yalnızca e-posta/şifre yeterli; ürün edinmek fatura ve
    // sağlayıcı kimliği doğurduğu için bu sınırda profil eksiksiz olmalı.
    const purchaseProfile = await getBillingProfile(req.user.id);
    assertPurchaseProfileComplete(purchaseProfile, { currency: req.body.currency });

    /*
     * Yönetici hesabı kendi sistemini kullanırken ücret ödemiyor: fatura
     * kesilmiyor, hizmet doğrudan açılıyor. Rol JETONDAN değil
     * veritabanından okunuyor — yetkisi alınmış bir hesap ücretsiz hizmet
     * almaya devam etmesin.
     */
    const [{ auth_user_role: role }] = await sql`SELECT auth_user_role(${req.user.id})`;
    const complimentary = role === "admin";

    const service = await createService(req.user.id, {
      planId,
      billingCycle,
      label,
      complimentary,
      legalAcceptance: acceptance,
      currency: req.body.currency,
    });
    recordServerJourney(req.user.id, "service_creation");

    // Ücretsiz olsa bile fatura kesiliyor: her hizmetin bir kaydı olmalı ve
    // hizmeti açan tek şey ödenmiş fatura olmalı.
    const plan = await findPlan(service.plan_id);
    const planName = plan?.name?.tr ?? service.plan_id;
    const invoice = await invoiceForService(service, {
      planName: complimentary ? `${planName} — yönetici hesabı (ücretsiz)` : planName,
      // Ücretsiz hizmet beklemesin; ödeme sağlayıcısına da gitmiyor.
      autoPay: complimentary ? true : undefined,
    });

    /*
     * Bildirim gönderimi siparişi bloklamıyor; hata günlüğe düşer.
     *
     * Faturayı olduğu gibi geçiyoruz. Bir dönem hizmetle birleştirilip
     * gönderiliyordu (`{...service, ...invoice}`); iki nesnede de id,
     * status ve currency olduğu için hangisinin kazandığı yayılma
     * sırasına bakıyordu — şablonun ihtiyacı olan alanların hepsi zaten
     * faturada.
     */
    void notifyInvoice(req.user.email, invoice, {
      paid: invoice.paid,
      lang: req.body.lang,
      theme: req.body.theme,
    });
    // Sahibe "yeni sipariş faturası" (+ otomatik ödendiyse "ödeme alındı") e-postası notifyInvoice içindeki kancadan gider
    // (billing-notices.js; eski sendAdminServiceOrderMail yerine, aynı olay için tek e-posta).

    // Ödendiyse hizmet etkinleşti; güncel hâlini döndürüyoruz.
    const current = (await findService(resourceUserId(req), service.id)) ?? service;

    res.status(201).json({
      status: "Service created",
      service: current,
      invoice: { id: invoice.id, number: invoice.number, total: invoice.total, paid: invoice.paid },
      complimentary,
    });
  } catch (error) {
    if (error instanceof ProfileError && error.code === "PURCHASE_PROFILE_INCOMPLETE") {
      return res.status(400).json({
        status: error.message,
        code: error.code,
        missingFields: error.missingFields,
      });
    }
    if (error instanceof OrderError) {
      // Bekleyen sipariş: 409 + mevcut faturanın özeti; panel kullanıcıyı onun ödeme ekranına götürür.
      if (error.code === "OPEN_ORDER_EXISTS") return res.status(409).json({ status: error.message, code: error.code, order: error.details });
      return res.status(400).json({ status: error.message, code: error.code });
    }
    console.error("[order] sipariş oluşturulamadı:", error);
    res.status(500).json({ status: "Error creating service", error: error.message });
  }
});

// ------------------------------------------------------------- faturalar ---

router.get("/invoices", requireAuth, invoiceListHandler({ listInvoices }));

router.get("/invoices/:id", requireAuth, invoiceDetailHandler({ findInvoice, resourceUserId }));

/**
 * Ödemeyi BAŞLATIR — artık doğrudan ONAYLAMIYOR.
 *
 * ₺0 fatura hâlâ anında kapanır (tahsil edilecek tutar yok). Diğerlerinde
 * Iyzico Checkout Form oturumu açılır ve müşterinin yönlendirileceği
 * `paymentPageUrl` dönülür; fatura yalnızca sağlayıcının sonucu callback/
 * webhook'ta doğrulandıktan sonra PAID olur (bkz. lib/invoices.js).
 */
const paymentStartLimiter = rateLimit({
  name: "payment-start", max: 6, windowSeconds: 600,
  keyFrom: (req) => `${req.user.id}:${req.params.id}`,
});
const paymentCallbackLimiter = rateLimit({
  name: "payment-callback", max: 60, windowSeconds: 3600,
  keyFrom: clientIp,
});
const paymentWebhookLimiter = rateLimit({
  name: "payment-webhook", max: 120, windowSeconds: 60,
  keyFrom: clientIp,
});

router.post("/invoices/:id/pay", requireAuth, requirePrivilegedAccountUnlock, paymentGuard, paymentStartLimiter, async (req, res) => {
  let idempotencyClaim = null;
  try {
    idempotencyClaim = await claimIdempotencyRequest(
      req.user.id,
      `invoice-payment:${req.params.id}`,
      req.get("Idempotency-Key"),
      { invoiceId: req.params.id, agreementsAccepted: req.body.agreementsAccepted === true },
    );
    if (idempotencyClaim?.replay) {
      return res.status(idempotencyClaim.status).json(idempotencyClaim.body);
    }
    recordServerJourney(req.user.id, "payment", "attempted");
    const result = await startIyzicoPayment(resourceUserId(req), req.params.id, {
      ip: clientIp(req),
      agreementsAccepted: req.body.agreementsAccepted === true,
    });

    if (result.free) {
      recordServerJourney(req.user.id, "payment");
      void notifyInvoice(req.user.email, result.invoice, {
        paid: true,
        lang: req.body?.lang,
        theme: req.body?.theme,
      });
      const body = { status: "Payment received", invoice: result.invoice };
      await completeIdempotencyRequest(req.user.id, idempotencyClaim, 200, body);
      return res.json(body);
    }

    const body = { status: "Payment initialized", paymentPageUrl: result.paymentPageUrl };
    await completeIdempotencyRequest(req.user.id, idempotencyClaim, 200, body);
    res.json(body);
  } catch (error) {
    if (error instanceof IdempotencyError) {
      const status = error.code === "IDEMPOTENCY_KEY_INVALID" ? 400 : 409;
      return res.status(status).json({ status: error.message, code: error.code });
    }
    let status = 500;
    let body;
    if (error instanceof InvoiceError) {
      status = ["PAYMENT_NOT_CONFIGURED", "PAYMENTS_DISABLED"].includes(error.code)
        ? 503
        : 400;
      body = { status: error.message, code: error.code };
    } else if (error instanceof IyzicoError) {
      console.error("[iyzico] ödeme başlatılamadı:", error.message);
      status = 502;
      body = { status: "Ödeme sağlayıcısına ulaşılamadı", code: "PAYMENT_PROVIDER_ERROR" };
    } else {
      console.error("[invoice] ödeme başlatılamadı:", error);
      body = { status: "Error", error: error.message };
    }
    await completeIdempotencyRequest(req.user.id, idempotencyClaim, status, body, true)
      .catch((saveError) => console.error("[idempotency] ödeme yanıtı saklanamadı:", saveError.message));
    return res.status(status).json(body);
  }
});

// ------------------------------------------------- alan adı kaydı (registrar) ---

const DOMAIN_ERROR_STATUS = {
  DOMAIN_REGISTRAR_UNAVAILABLE: 503,
  DOMAIN_NOT_AVAILABLE: 409,
  DOMAIN_REGISTRATION_EXISTS: 409,
  DOMAIN_NOT_SOLD: 400,
  DOMAIN_INVALID: 400,
  DOMAIN_TARGET_CONFLICT: 400,
  INVALID_CURRENCY: 400,
  REGISTRANT_PROFILE_INCOMPLETE: 400,
  DEPLOYMENT_NOT_FOUND: 404,
  DOMAIN_REGISTRATION_NOT_RETRYABLE: 409,
  ADMIN_REQUIRED: 403,
};

function domainErrorResponse(res, error) {
  if (error instanceof DomainRegistrationError) {
    const body = { status: error.message, code: error.code };
    if (error.missingFields) body.missingFields = error.missingFields;
    return res.status(DOMAIN_ERROR_STATUS[error.code] ?? 400).json(body);
  }
  if (error instanceof RegistrarError) {
    return error.retryable
      ? res.status(503).json({ status: "Registrar unavailable", code: "DOMAIN_REGISTRAR_UNAVAILABLE" })
      : res.status(502).json({ status: "Registrar error", code: "DOMAIN_REGISTRAR_ERROR" });
  }
  // Ham sorgu/kişi verisi günlüğe yazılmaz; yalnız hata türü.
  console.error(`[domains] istek başarısız: ${error?.code ?? error?.name ?? "hata"}`);
  return res.status(500).json({ status: "Domain request failed", code: "DOMAIN_REQUEST_FAILED" });
}

const domainSearchUserLimiter = rateLimit({
  name: "domain-search-user", max: 30, windowSeconds: 60, keyFrom: (req) => req.user.id,
});
const domainSearchIpLimiter = rateLimit({
  name: "domain-search-ip", max: 90, windowSeconds: 60, keyFrom: clientIp,
});
const domainReadLimiter = rateLimit({
  name: "domain-read", max: 120, windowSeconds: 60, keyFrom: (req) => req.user.id,
});
const domainOrderLimiter = rateLimit({
  name: "domain-order", max: 6, windowSeconds: 3600, keyFrom: (req) => req.user.id,
});

router.get("/domains/registrar", requireAuth, domainReadLimiter, async (req, res) => {
  try {
    res.json(await registrarOverview(req.user.id, req.query.currency));
  } catch (error) {
    domainErrorResponse(res, error);
  }
});

router.get("/domains/search", requireAuth, domainSearchIpLimiter, domainSearchUserLimiter, async (req, res) => {
  try {
    res.json(await searchDomains(req.user.id, req.query.q, req.query.currency));
  } catch (error) {
    domainErrorResponse(res, error);
  }
});

router.get("/domains/registrations", requireAuth, domainReadLimiter, async (req, res) => {
  try {
    res.json({ registrations: await listDomainRegistrations(req.user.id) });
  } catch (error) {
    domainErrorResponse(res, error);
  }
});

router.post(
  "/domains/registrations",
  requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, domainOrderLimiter, reqBody(["domain", "years", "currency"]),
  async (req, res) => {
    let idempotencyClaim = null;
    try {
      const acceptance = readLegalAcceptance(req, res, "SERVICE_PAID");
      if (!acceptance) return;
      const { domain, years, currency, deploymentId, includeWww, asAccountDomain, makeDefault } = req.body;
      idempotencyClaim = await claimIdempotencyRequest(
        req.user.id,
        "domain-registration",
        req.get("Idempotency-Key"),
        { domain, years, currency, deploymentId: deploymentId ?? null, includeWww: includeWww ?? null, asAccountDomain: asAccountDomain ?? null, makeDefault: makeDefault ?? null },
      );
      if (idempotencyClaim?.replay) {
        return res.status(idempotencyClaim.status).json(idempotencyClaim.body);
      }
      const created = await createDomainRegistration(
        req.user.id, { domain, years, currency, deploymentId, includeWww, asAccountDomain, makeDefault }, { legalAcceptance: acceptance },
      );
      await completeIdempotencyRequest(req.user.id, idempotencyClaim, 201, created);
      res.status(201).json(created);
    } catch (error) {
      if (error instanceof IdempotencyError) {
        const status = error.code === "IDEMPOTENCY_KEY_INVALID" ? 400 : 409;
        return res.status(status).json({ status: error.message, code: error.code });
      }
      const body = error instanceof DomainRegistrationError
        ? { status: error.message, code: error.code, ...(error.missingFields ? { missingFields: error.missingFields } : {}) }
        : null;
      if (body) {
        await completeIdempotencyRequest(
          req.user.id, idempotencyClaim, DOMAIN_ERROR_STATUS[error.code] ?? 400, body, true,
        ).catch((saveError) => console.error("[idempotency] alan adı yanıtı saklanamadı:", saveError.message));
      } else {
        await completeIdempotencyRequest(
          req.user.id, idempotencyClaim, 500, { status: "Domain request failed", code: "DOMAIN_REQUEST_FAILED" }, true,
        ).catch(() => {});
      }
      domainErrorResponse(res, error);
    }
  },
);

/**
 * Iyzico'nun müşteri TARAYICISINI yönlendirdiği kimlik doğrulamasız adres.
 *
 * Form-urlencoded `token` gönderiyor — bu tek route için dar limitli ayrı
 * bir gövde ayrıştırıcı ekliyoruz, genel `express.json()` diğer uçları
 * etkilemez (Content-Type application/json olmayan isteklerde zaten
 * devreye girmiyor). Sonuç ne olursa olsun tarayıcı panele geri
 * yönlendiriliyor; asıl doğrulama/tamamlama sunucu tarafında (aşağıda).
 */
router.post(
  "/payments/iyzico/callback",
  paymentCallbackLimiter,
  express.urlencoded({ extended: false, limit: "4kb" }),
  async (req, res) => {
    const panelUrl = (process.env.PANEL_URL || CORS_ORIGINS[0] || "").replace(/\/+$/, "");
    const token = req.body?.token;

    if (!token) {
      return res.redirect(302, `${panelUrl}/clientarea/invoices?payment=error`);
    }

    try {
      const { succeeded, review, invoice } = await completeIyzicoCheckout(token, { ip: clientIp(req) });
      if (succeeded && invoice?.user_id) recordServerJourney(invoice.user_id, "payment");
      if (!succeeded && !review && invoice?.user_id) void onPaymentFailed({ userId: invoice.user_id, ip: clientIp(req) });
      const outcome = succeeded ? "success" : review ? "review" : "failed";
      // /pay sayfasına dönüyoruz (fatura detayına değil): sonuç ekranı —
      // başarı ya da "tekrar dene" formu — orada (bkz. invoice-pay.tsx).
      const target = invoice
        ? `${panelUrl}/clientarea/invoices/${invoice.id}/pay?payment=${outcome}`
        : `${panelUrl}/clientarea/invoices?payment=${outcome}`;
      return res.redirect(302, target);
    } catch (error) {
      console.error("[iyzico] callback işlenemedi:", error.message);
      return res.redirect(302, `${panelUrl}/clientarea/invoices?payment=error`);
    }
  },
);

/**
 * Iyzico'nun SUNUCUDAN sunucuya gönderdiği kimlik doğrulamasız bildirim.
 *
 * Callback'le AYNI tamamlama fonksiyonunu çağırıyor — ikisi de aynı ödemeyi
 * bildirebilir, payment_attempt_complete idempotent olduğu için sorun
 * değil (bkz. db/021_payment_attempts.sql). Webhook gövdesi tutar
 * taşımıyor; tutar/para birimi doğrulaması completeIyzicoCheckout içinde
 * Iyzico'dan yeniden sorgulanarak yapılıyor.
 *
 * İmza geçersizse ya da bilmediğimiz bir olay tipiyse 200 dönüp yok
 * sayıyoruz — Iyzico 2xx alana kadar 15 dakikada bir 3 kez tekrar dener,
 * gerçek bir hata olmayan durumda o döngüye sokmanın anlamı yok.
 */
router.post("/payments/iyzico/webhook", paymentWebhookLimiter, async (req, res) => {
  const body = req.body || {};
  const signatureOk = verifyWebhookSignature({
    iyziEventType: body.iyziEventType,
    iyziPaymentId: body.iyziPaymentId,
    token: body.token,
    paymentConversationId: body.paymentConversationId,
    status: body.status,
    signature: req.headers["x-iyz-signature-v3"],
  });

  if (!signatureOk) {
    console.warn("[iyzico] webhook imzası doğrulanamadı");
    return res.sendStatus(200);
  }

  if (body.iyziEventType !== "CHECKOUT_FORM_AUTH" || !body.token) {
    return res.sendStatus(200);
  }

  try {
    await completeIyzicoCheckout(body.token, {});
  } catch (error) {
    console.error("[iyzico] webhook işlenemedi:", error.message);
    // Geçici sağlayıcı/veritabanı arızasında 5xx dönmeliyiz ki iyzico
    // bildirimi tekrar denesin. İmzasız/bilinmeyen olaylar yukarıda 200'dür.
    return res.status(503).json({ status: "Webhook processing deferred", code: "WEBHOOK_RETRY" });
  }
  return res.sendStatus(200);
});

// ------------------------------------------------------------------ Paddle ---

router.get("/payments/paddle/config", async (_req, res) => {
  try {
    res.json(await getPaddleClientConfig());
  } catch (error) {
    if (error instanceof PaddleError) {
      return res.status(503).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.post("/payments/paddle/checkout", requireAuth, requirePrivilegedAccountUnlock, paymentGuard, paymentStartLimiter, async (req, res) => {
  try {
    const { planId, billingCycle, invoiceId, agreementsAccepted, label, adminTestFree, discountCode } = req.body ?? {};
    const checkout = await preparePaddleCheckout(resourceUserId(req), {
      planId,
      billingCycle,
      invoiceId,
      agreementsAccepted: agreementsAccepted === true,
      label,
      adminTestFree: adminTestFree === true,
      discountCode: typeof discountCode === "string" ? discountCode : null,
    });
    recordServerJourney(req.user.id, "payment", "attempted");
    res.json({ status: "ok", checkout });
  } catch (error) {
    if (error instanceof PaddleError) {
      const status = error.code === "ADMIN_REQUIRED"
        ? 403
        : ["PADDLE_NOT_CONFIGURED", "PADDLE_ENV_INVALID", "PADDLE_PRICE_NOT_CONFIGURED", "PADDLE_DISCOUNT_NOT_CONFIGURED"].includes(error.code)
          ? 503
          : 400;
      return res.status(status).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.post("/payments/paddle/setup-checkout", requireAuth, requirePrivilegedAccountUnlock, paymentGuard, paymentStartLimiter, async (req, res) => {
  try {
    const { packageId, agreementsAccepted } = req.body ?? {};
    const checkout = await prepareSetupCheckout(resourceUserId(req), { packageId, agreementsAccepted: agreementsAccepted === true });
    recordServerJourney(req.user.id, "payment", "attempted");
    res.json({ status: "ok", checkout });
  } catch (error) {
    if (error instanceof PaddleError) {
      const status = ["PADDLE_NOT_CONFIGURED", "PADDLE_ENV_INVALID", "PADDLE_PRICE_NOT_CONFIGURED"].includes(error.code) ? 503 : 400;
      return res.status(status).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.post("/payments/paddle/portal", requireAuth, paymentStartLimiter, async (req, res) => {
  try {
    const session = await createPaddlePortalUrl(resourceUserId(req));
    res.json({ status: "ok", url: session.url });
  } catch (error) {
    if (error instanceof PaddleError) {
      const status = error.code === "PADDLE_CUSTOMER_NOT_FOUND"
        ? 404
        : ["PADDLE_NOT_CONFIGURED", "PADDLE_ENV_INVALID", "PADDLE_PORTAL_UNAVAILABLE", "PADDLE_UNAVAILABLE"].includes(error.code)
          ? 503
          : 400;
      return res.status(status).json({ status: error.message, code: error.code });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.post("/payments/paddle/webhook", paymentWebhookLimiter, async (req, res) => {
  const signature = req.get("paddle-signature") || req.get("Paddle-Signature") || "";
  try {
    const result = await processPaddleWebhook(
      { rawBody: req.body, signature },
      {
        onSetupPaid: async ({ userId, packageId, transactionId, total, currencyCode, sandbox }) => {
          await createTicket(userId, {
            department: "TECHNICAL",
            priority: "HIGH",
            subject: "Canlıya alma hizmeti ödendi: kurulumu başlatın",
            message: [
              "Canlıya alma hizmeti için ödeme alındı.",
              `Paket: ${packageId}`,
              `Tutar: ${total} ${currencyCode}${sandbox ? " (sandbox)" : ""}`,
              `Paddle işlem: ${transactionId}`,
              "Müşteriyle iletişime geçilip depo, alan adı ve ortam değişkenleri alınarak kurulum başlatılmalıdır (3 iş günü).",
            ].join("\n"),
          });
          recordServerJourney(userId, "payment");
        },
        // Sahibe "ödeme alındı" (billing-notices.js): fatura Paddle webhook'unda PAID olduğu anda; tekrar eden webhook ikinci e-posta üretmez.
        onPaymentFailed: (problem) => notifyOwnerPaymentProblem(problem),
        onPaymentCompleted: ({ user_id, invoice_id, transactionId }) => {
          void notifyInvoiceEvent(invoice_id);
          recordServerJourney(user_id, "payment");
          void notifyPaddlePaymentCompleted({
            userId: user_id,
            invoiceId: invoice_id,
            transactionId,
          }).catch((err) => {
            console.warn(`[paddle] fatura e-postası gönderilemedi: ${err?.message ?? err}`);
          });
        },
      },
    );
    return res.status(200).json({ status: "ok", ...result });
  } catch (error) {
    if (error instanceof PaddleWebhookAuthError) {
      console.warn(`[paddle] webhook imza doğrulaması reddedildi: ${error.code}`);
      return res.status(401).json({ status: error.message, code: error.code });
    }
    if (error instanceof PaddleError && error.code === "PADDLE_PAYLOAD_INVALID") {
      return res.status(400).json({ status: error.message, code: error.code });
    }
    console.error(`[paddle] webhook işlenemedi: ${error?.message ?? error}`);
    // 2xx dönülmez: Paddle teslimatı yeniden dener.
    return res.status(503).json({ status: "Webhook processing deferred", code: "WEBHOOK_RETRY" });
  }
});

/** Ayrı Veritabanları ekranındaki bütün harici bağlantılar. */
router.get("/database-connections", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", connections: await listConnectionsForUser(req.user.id) });
  } catch (error) {
    console.error("[db-admin] genel liste yüklenemedi:", error);
    res.status(500).json({ status: "Error", error: error.message });
  }
});

/** Kullanıcının bir hizmete bağlı "veritabanlarım" listesi. */
router.get("/services/:id/database-connections", requireAuth, async (req, res) => {
  try {
    res.json({
      status: "ok",
      connections: await listConnectionsForUser(req.user.id, req.params.id),
    });
  } catch (error) {
    console.error("[db-admin] liste yüklenemedi:", error);
    res.status(500).json({ status: "Error", error: error.message });
  }
});

/**
 * Adminer'a otomatik giriş bileti üretir.
 *
 * Sunucu adresi/kullanıcı adı/şifre yanıtta ASLA dönmez — yalnızca bir
 * `ticket` ve panelin açacağı `url`. Gerçek bağlantı bilgisi Redis'te çok
 * kısa ömürlü durur, Adminer tarafı onu çözüp otomatik giriş yapar (bkz.
 * adminer/README.md).
 */
router.post("/database-connections/:id/session", requireAuth, requireAccountReauth, async (req, res) => {
  try {
    const { ticket, expiresInSeconds } = await issueDatabaseSession(resourceUserId(req), req.params.id);
    const base = databaseAdminBase(req);
    if (!base) {
      return res.status(503).json({
        status: "Database admin panel not configured",
        code: "ADMINER_NOT_CONFIGURED",
      });
    }
    res.json({
      status: "ok",
      url: `${base}/launch.php?ticket=${encodeURIComponent(ticket)}`,
      expiresInSeconds,
    });
  } catch (error) {
    if (error instanceof DatabaseConnectionError) {
      const status = ["SERVICE_SUSPENDED", "TRIAL_PAYMENT_REQUIRED"].includes(error.code) ? 402 : 400;
      return res.status(status).json({ status: error.message, code: error.code });
    }
    console.error("[db-admin] oturum bileti üretilemedi:", error);
    res.status(500).json({ status: "Error", error: error.message });
  }
});

const managedDatabaseCreateLimiter = rateLimit({
  name: "managed-database-create", max: 4, windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
const managedDatabaseMutationLimiter = rateLimit({
  name: "managed-database-mutation", max: 20, windowSeconds: 600,
  keyFrom: (req) => req.user.id,
});

/** Ayrı Veritabanları ekranındaki bütün yönetilen kaynaklar. */
router.get("/managed-databases", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", ...(await listAllManagedDatabases(req.user.id)) });
  } catch (error) {
    console.error("[database] genel liste yüklenemedi:", error);
    res.status(500).json({ status: "Error", code: "DATABASE_LIST_FAILED" });
  }
});

router.get("/services/:id/managed-databases", requireAuth, async (req, res) => {
  try {
    const result = await listManagedDatabases(resourceUserId(req), req.params.id);
    res.json({ status: "ok", ...result, ...(req.pat ? { databases: stripDatabaseSecrets(result.databases) } : {}) });
  } catch (error) {
    managedDatabaseErrorResponse(res, error);
  }
});

router.post(
  "/services/:id/managed-databases",
  requireAuth,
  requirePrivilegedAccountUnlock,
  managedDatabaseCreateLimiter,
  reqBody(["name", "engine"]),
  async (req, res) => {
    try {
      const database = await createManagedDatabase(resourceUserId(req), req.params.id, req.body);
      res.status(201).json({ status: "Database provisioning started", database });
    } catch (error) {
      managedDatabaseErrorResponse(res, error);
    }
  },
);

router.get("/managed-databases/:id/logs", requireAuth, requirePrivilegedAccountUnlock,
  requireAccountReauth, rateLimit({ name: "database-log-read", max: 60, windowSeconds: 600, keyFrom: (req) => req.user.id }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { res.json({ status: "ok", ...(await managedDatabaseLogs(resourceUserId(req), req.params.id, req.query.lines)) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

router.get("/managed-databases/:id/backups", requireAuth, requirePrivilegedAccountUnlock,
  rateLimit({ name: "database-backup-read", max: 60, windowSeconds: 600, keyFrom: (req) => req.user.id }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { res.json({ status: "ok", ...(await managedDatabaseBackups(resourceUserId(req), req.params.id)) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

router.post("/managed-databases/:id/backups", requireAuth, requirePrivilegedAccountUnlock,
  rateLimit({ name: "database-backup-write", max: 10, windowSeconds: 600, keyFrom: (req) => req.user.id }), async (req, res) => {
    try { res.status(201).json({ status: "ok", backup: await enableManagedDatabaseBackup(resourceUserId(req), req.params.id, req.body) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

// Elle "şimdi yedekle": saatte en fazla 3 (yedek işi sunucuyu yorar; zamanlanmış günlük yedek zaten var).
router.post("/managed-databases/:id/backups/run", requireAuth, requirePrivilegedAccountUnlock,
  rateLimit({ name: "database-backup-run", max: 3, windowSeconds: 3600, keyFrom: (req) => req.user.id }), async (req, res) => {
    try { res.status(202).json({ status: "ok", backup: await runManagedDatabaseBackupNow(resourceUserId(req), req.params.id) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

// Zamanlanmış herhangi bir yedekten geri yükleme: yeniden kimlik doğrulama + veritabanı adı onayı (başlık) gerekir.
// Yedek kimliği yalnız bu veritabanının kendi yürütme listesinden çözülür; sunucu dosya yolu istemciden gelmez.
router.post("/managed-databases/:id/backups/:backupId/restore", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth,
  rateLimit({ name: "database-backup-restore", max: 5, windowSeconds: 3600, keyFrom: (req) => req.user.id }), async (req, res) => {
    req.setTimeout?.(0);
    res.set("Cache-Control", "no-store");
    try {
      const restore = await restoreManagedDatabaseFromBackup(resourceUserId(req), req.params.id, req.params.backupId, {
        confirmation: req.get("x-confirm-database"),
        skipSnapshot: req.body?.skipSnapshot === true,
      });
      res.status(202).json({ status: "ok", restore });
    } catch (error) { managedDatabaseErrorResponse(res, error); }
  });

router.get("/managed-databases/:id/restores/:restoreId", requireAuth, requirePrivilegedAccountUnlock,
  rateLimit({ name: "database-restore-status", max: 240, windowSeconds: 600, keyFrom: (req) => req.user.id }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { res.json({ status: "ok", restore: await managedDatabaseRestoreStatus(resourceUserId(req), req.params.id, req.params.restoreId) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

router.get("/managed-databases/:id/dump", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth,
  rateLimit({ name: "database-dump", max: 6, windowSeconds: 3600, keyFrom: (req) => req.user.id }), async (req, res) => {
    req.setTimeout?.(0);
    res.set("Content-Disposition", `attachment; filename="database-${String(req.params.id).replace(/[^A-Za-z0-9-]/g, "").slice(0, 40)}.dump"`);
    try { await dumpManagedDatabase(resourceUserId(req), req.params.id, res); }
    catch (error) { if (res.headersSent) return res.destroy(); res.removeHeader("Content-Disposition"); managedDatabaseErrorResponse(res, error); }
  });

router.post("/managed-databases/:id/restore", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth,
  rateLimit({ name: "database-restore", max: 3, windowSeconds: 3600, keyFrom: (req) => req.user.id }), async (req, res) => {
    req.setTimeout?.(0);
    try {
      const result = await restoreManagedDatabase(resourceUserId(req), req.params.id, req, req.get("x-confirm-database"));
      res.json({ status: "ok", bytes: result.bytes });
    } catch (error) { managedDatabaseErrorResponse(res, error); }
  });

router.post("/managed-databases/:id/restore-request", requireAuth, requirePrivilegedAccountUnlock,
  rateLimit({ name: "database-restore-request", max: 5, windowSeconds: 3600, keyFrom: (req) => req.user.id }), async (req, res) => {
    try { await requestManagedDatabaseRestore(resourceUserId(req), req.params.id, req.body); res.status(202).json({ status: "ok" }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

router.get(
  "/managed-databases/:id/connection",
  requireAuth,
  requirePrivilegedAccountUnlock,
  requireAccountReauth,
  managedDatabaseMutationLimiter,
  async (req, res) => {
    try {
      res.json({ status: "ok", ...(await managedDatabaseConnection(resourceUserId(req), req.params.id)) });
    } catch (error) {
      managedDatabaseErrorResponse(res, error);
    }
  },
);

router.get(
  "/managed-databases/:id/explorer",
  requireAuth,
  requirePrivilegedAccountUnlock,
  requireAccountReauth,
  managedDatabaseMutationLimiter,
  async (req, res) => {
    try {
      const collection = typeof req.query.collection === "string" ? req.query.collection : null;
      res.json({ status: "ok", ...(await browseManagedMongoDatabase(resourceUserId(req), req.params.id, collection)) });
    } catch (error) {
      managedDatabaseErrorResponse(res, error);
    }
  },
);

for (const [method, action] of [["post", "open"], ["delete", "close"], ["get", "status"]]) {
  router[method]("/managed-databases/:id/compass", requireAuth, requirePrivilegedAccountUnlock,
    ...(method === "post" ? [requireAccountReauth] : []), managedDatabaseMutationLimiter,
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      try { res.json(await compassSession(resourceUserId(req), req.params.id, action, clientIp(req))); }
      catch (error) {
        if (error.message === "COMPASS_UNAVAILABLE") return res.status(503).json({ code: "COMPASS_UNAVAILABLE", status: "Temporary connection unavailable. Please try again." });
        managedDatabaseErrorResponse(res, error);
      }
    });
}

router.post(
  "/managed-databases/:id/mongo-session",
  requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, managedDatabaseMutationLimiter,
  async (req, res) => {
    try {
      const { ticket, expiresInSeconds } = await issueManagedMongoSession(resourceUserId(req), req.params.id);
      const base = databaseAdminBase(req, "MONGO_ADMIN_URL");
      if (!base) return res.status(503).json({ status: "Mongo admin panel not configured", code: "ADMINER_NOT_CONFIGURED" });
      res.json({ status: "ok", url: `${base}/mongo/?ticket=${encodeURIComponent(ticket)}`, expiresInSeconds });
    } catch (error) { managedDatabaseErrorResponse(res, error); }
  },
);

router.post(
  "/managed-databases/:id/redis-session",
  requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, managedDatabaseMutationLimiter,
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const { ticket, expiresInSeconds } = await issueManagedRedisSession(resourceUserId(req), req.params.id);
      const base = databaseAdminBase(req, "REDIS_ADMIN_URL");
      if (!base) return res.status(503).json({ status: "Redis admin panel not configured", code: "ADMINER_NOT_CONFIGURED" });
      res.json({ status: "ok", url: `${base}/redis/?ticket=${encodeURIComponent(ticket)}`, expiresInSeconds });
    } catch (error) { managedDatabaseErrorResponse(res, error); }
  },
);

/**
 * PostgreSQL/MySQL için tarayıcı aracı. `tool` allowlist'tir: "adminer"
 * (varsayılan) ya da yalnız MySQL için "phpmyadmin". Yanıtta yalnız URL döner.
 */
router.post(
  "/managed-databases/:id/session",
  requireAuth,
  requirePrivilegedAccountUnlock,
  requireAccountReauth,
  managedDatabaseMutationLimiter,
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    const tool = databaseSessionTool(req.body?.tool);
    if (!tool) {
      return res.status(400).json({ status: "Unsupported database admin tool", code: "DATABASE_ADMIN_TOOL_INVALID" });
    }
    try {
      const { ticket, expiresInSeconds } = await issueManagedDatabaseSession(resourceUserId(req), req.params.id, tool);
      const base = databaseAdminBase(req, tool === "phpmyadmin" ? "PHPMYADMIN_URL" : "");
      if (!base) {
        return res.status(503).json({
          status: "Database admin panel not configured",
          code: "ADMINER_NOT_CONFIGURED",
        });
      }
      const entry = tool === "phpmyadmin" ? "pma-launch.php" : "launch.php";
      res.json({
        status: "ok",
        tool,
        url: `${base}/${entry}?ticket=${encodeURIComponent(ticket)}`,
        expiresInSeconds,
      });
    } catch (error) {
      managedDatabaseErrorResponse(res, error);
    }
  },
);

/** Motordaki veritabanını motordaki projeye bağlama; bağ değişkeni projenin sonraki dağıtımında ya da yeniden başlatmasında gelir. */
router.get("/managed-databases/:id/links", requireAuth, async (req, res) => {
  try { res.json({ status: "ok", links: await managedDatabaseLinks(resourceUserId(req), req.params.id) }); }
  catch (error) { managedDatabaseErrorResponse(res, error); }
});
router.post("/managed-databases/:id/links", requireAuth, requirePrivilegedAccountUnlock, managedDatabaseMutationLimiter,
  reqBody(["deploymentId"]), async (req, res) => {
    try { res.status(201).json({ status: "ok", link: await linkManagedDatabase(resourceUserId(req), req.params.id, req.body) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });
router.delete("/managed-databases/:id/links/:deploymentId", requireAuth, requirePrivilegedAccountUnlock, managedDatabaseMutationLimiter,
  async (req, res) => {
    try { res.json({ status: "ok", link: await unlinkManagedDatabase(resourceUserId(req), req.params.id, req.params.deploymentId) }); }
    catch (error) { managedDatabaseErrorResponse(res, error); }
  });

for (const action of ["start", "stop", "restart"]) {
  router.post(
    `/managed-databases/:id/${action}`,
    requireAuth,
    requirePrivilegedAccountUnlock,
    managedDatabaseMutationLimiter,
    async (req, res) => {
      try {
        const database = await controlManagedDatabase(resourceUserId(req), req.params.id, action);
        res.json({ status: "Database operation queued", database });
      } catch (error) {
        managedDatabaseErrorResponse(res, error);
      }
    },
  );
}

router.delete(
  "/managed-databases/:id",
  requireAuth,
  requirePrivilegedAccountUnlock,
  managedDatabaseMutationLimiter,
  async (req, res) => {
    if (req.body?.confirmation !== "DELETE") {
      return res.status(400).json({
        status: "Deletion confirmation required",
        code: "DELETE_CONFIRMATION_REQUIRED",
      });
    }
    try {
      await removeManagedDatabase(resourceUserId(req), req.params.id);
      res.json({ status: "Database deleted" });
    } catch (error) {
      managedDatabaseErrorResponse(res, error);
    }
  },
);

/** Hizmet adı değişikliği; yalnızca ad alanı güncellenir, fiyat/durum değişmez. */
const serviceRenameLimiter = rateLimit({
  name: "service-rename", max: 30, windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
router.patch("/services/:id", requireAuth, requirePrivilegedAccountUnlock, serviceRenameLimiter, async (req, res) => {
  if (typeof req.body?.label !== "string" && req.body?.label !== null) {
    return res.status(400).json({ status: "Service label must be a string", code: "INVALID_SERVICE_LABEL" });
  }
  try {
    const service = await renameService(req.user.id, req.params.id, req.body.label);
    if (!service) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    res.json({ status: "Service renamed", service });
  } catch (error) {
    if (error instanceof OrderError) return res.status(400).json({ status: error.message, code: error.code });
    res.status(500).json({ status: "Error renaming service", error: error.message });
  }
});

/** Dönem sonunda kapanmak üzere iptal. */
const serviceMutationLimiter = rateLimit({
  name: "service-mutation", max: 6, windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
// Hata takibi ürünü (GlitchTip arka planda; müşteri GlitchTip'e girmez). Ayarlar eksikse uçlar 503 ERROR_TRACKING_UNAVAILABLE döner.
router.use(createErrorTrackingRouter({
  requireAuth,
  findService,
  resourceUserId,
  service: errorTracking.service,
  store: errorTracking.store,
  config: errorTracking.config,
  limiters: {
    create: rateLimit({ name: "error-tracking-create", max: 10, windowSeconds: 3600, keyFrom: (req) => req.user.id }),
    mutate: rateLimit({ name: "error-tracking-mutate", max: 60, windowSeconds: 3600, keyFrom: (req) => req.user.id }),
    read: rateLimit({ name: "error-tracking-read", max: 120, windowSeconds: 60, keyFrom: (req) => req.user.id }),
  },
}));
/** İptalden önce sunulan "kal" teklifi: müşteri başına bir kez, yalnız Paddle aboneliği olan aktif hizmette. */
router.get("/services/:id/retention-offer", requireAuth, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const current = await findService(resourceUserId(req), req.params.id);
    if (!current) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    res.json({ status: "ok", ...(await retentionOfferFor(current, resourceUserId(req))) });
  } catch (error) {
    // Teklif yalnız ek bir fırsattır; hata iptali engellememeli.
    console.error("[retention] teklif okunamadı:", error.message);
    res.json({ status: "ok", available: false });
  }
});

router.post("/services/:id/retention-offer/accept", requireAuth, serviceMutationLimiter, async (req, res) => {
  try {
    const current = await findService(resourceUserId(req), req.params.id);
    if (!current) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    const result = await acceptRetentionOffer(current, resourceUserId(req));
    res.json({ status: "Retention offer applied", ...result });
  } catch (error) {
    if (error instanceof RetentionOfferError) return res.status(409).json({ status: error.message, code: error.code });
    if (error instanceof PaddleError) {
      console.error(`[paddle] iptal teklifi uygulanamadı: ${error.code ?? error.name}`);
      return res.status(502).json({ status: "Paddle indirimi uygulayamadı; tekrar deneyebilirsiniz", code: "PADDLE_DISCOUNT_FAILED" });
    }
    res.status(500).json({ status: "Error", error: error.message });
  }
});

router.post("/services/:id/cancel", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, serviceMutationLimiter, async (req, res) => {
  try {
    const current = await findService(resourceUserId(req), req.params.id);
    if (!current) {
      return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    }
    // Paddle aboneliği önce Paddle'da iptal edilir; başarısızsa yerel kayıt dokunulmadan kalır (kart çekilmeye devam etmesin).
    const paddle = await cancelPaddleSubscriptionForService(current);
    if (paddle.scheduled) {
      recordServerJourney(req.user.id, "cancellation");
      return res.json({ status: "Cancellation scheduled", service: { ...current, cancel_scheduled_at: paddle.effectiveAt }, cancelScheduledAt: paddle.effectiveAt });
    }
    const service = await cancelService(resourceUserId(req), req.params.id);
    if (!service) {
      return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    }
    recordServerJourney(req.user.id, "cancellation");
    res.json({ status: "Service cancelled", service });
  } catch (error) {
    if (error instanceof PaddleError) {
      console.error(`[paddle] abonelik iptali başarısız: ${error.code ?? error.name}`);
      return res.status(502).json({ status: "Paddle aboneliği iptal edemedi; hizmet değişmedi", code: "PADDLE_CANCEL_FAILED" });
    }
    res.status(500).json({ status: "Error cancelling service", error: error.message });
  }
});

/**
 * İptal edilmiş hizmetin Coolify kaynaklarını kalıcı siler. Fatura ve
 * hizmet satırı yasal/ticari kayıt için korunur; yalnız kaynaklar kaldırılır.
 * Her kaynak silinmeden hizmet TERMINATED'a geçirilmez; kullanıcı işlemi
 * tekrar deneyebilir ve kayıt yönetim panelinde saklanır.
 */
router.delete("/services/:id", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, serviceMutationLimiter, async (req, res) => {
  if (req.body?.confirmation !== "DELETE") {
    return res.status(400).json({ status: "Deletion confirmation required", code: "DELETE_CONFIRMATION_REQUIRED" });
  }
  try {
    let service = await findService(resourceUserId(req), req.params.id);
    if (!service) return res.status(404).json({ status: "Service not found", code: "SERVICE_NOT_FOUND" });
    if(service.status === "SUSPENDED"){
      await cancelPaddleSubscriptionForService(service);
      service=await cancelService(resourceUserId(req),req.params.id,"SUSPENDED");
      if(!service)return res.status(409).json({code:"SERVICE_STATE_CHANGED",status:"Service changed; reload before deleting"});
    }
    if (service.status !== "CANCELLED") {
      return res.status(409).json({ status: "Cancel service before deleting resources", code: "SERVICE_NOT_CANCELLED" });
    }
    await removeAllManagedDatabasesForService(resourceUserId(req), req.params.id);
    const deployments = await listDeployments(resourceUserId(req), req.params.id);
    for (const deployment of deployments) await removeDeployment(resourceUserId(req), deployment.id, { detachAdopted: true });
    // Dağıtımlar silinince Coolify yalnız boş bir üst proje bırakır. Hizmet
    // kalıcı kapatılmadan önce o projeyi de temizle; başarısız olursa hizmeti
    // TERMINATED yapmayarak güvenli biçimde yeniden denemeye izin ver.
    await removeServiceProject(service.coolify_project_uuid, deleteCoolifyProject);
    const terminated = await terminateService(resourceUserId(req), req.params.id);
    if (!terminated) {
      throw new DeployError("SERVICE_TERMINATION_FAILED", "Hizmet sonlandırılamadı");
    }
    // Hata takibi organizasyonu (GlitchTip) silinir; başarısızsa silme kuyruğundan zamanlayıcı yeniden dener, istek bloklanmaz.
    if (errorTracking.service) await errorTracking.service.disable(terminated.id ?? req.params.id).catch((error) => console.warn(`[error-tracking] hizmet silinirken organizasyon silinemedi (${error?.name ?? "Error"})`));
    res.json({ status: "Service resources deleted", service: terminated });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/**
 * Dağıtım hatalarını tek yerde yanıta çeviriyoruz. Coolify'dan gelen ham
 * hata metni kullanıcıya gösterilmez — altyapı ayrıntısı sızdırır.
 */
function deployErrorResponse(res, error) {
  if (error instanceof ZipError) return zipErrorResponse(res, error);
  if (error instanceof gitlab.GitLabError) return gitlabErrorResponse(res, error);
  if (error instanceof giteaOAuth.GiteaOAuthError) return giteaOAuthErrorResponse(res, error);
  if (error.name === "CoolifyError" && error.code === "BUILD_IN_PROGRESS") {
    return res.status(409).json({ status: "Deployment already in progress", code: "BUILD_IN_PROGRESS" });
  }
  if (error.name === "CoolifyError" && error.code === "DEPLOYMENT_POLICY_BLOCKED") {
    return res.status(422).json({ status: error.message, code: error.code, rule: error.rule });
  }
  if (error.name === "CoolifyError" && error.code === "BUILD_PREFLIGHT_BLOCKED") {
    // Ön kontrol: derleme Coolify'a gönderilmedi; panel bulguların TR/EN mesajını gösterir.
    return res.status(422).json({ status: error.message, code: error.code, findings: error.findings || [] });
  }
  if (error.name === "CoolifyError" && error.code === "DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE") {
    return res.status(503).json({ status: error.message, code: error.code });
  }
  if (error?.name === "EngineRuntimeError") {
    console.error(`[runtime] ${error.code}`);
    return res.status(error.code === "ENGINE_TIMEOUT" ? 504 : 502).json({ status: "Runtime unavailable", code: "RUNTIME_UNAVAILABLE" });
  }
  if (error instanceof ComposeRejectedError) {
    return res.status(422).json({ status: "Compose configuration rejected", code: "COMPOSE_INVALID", issues: error.issues });
  }
  if (error instanceof DeployError || error?.name === "PublicGitError") {
    // Panel bu iki koddan "ödeme yapılması gerekiyor" uyarısını ve
    // başlat/yeniden dağıt düğmelerinin kapalı kalması gerektiğini anlıyor;
    // diğer doğrulama hatalarından (400) ayırt edilsin diye 402 dönüyor.
    let status = 400;
    if (["SERVICE_SUSPENDED", "TRIAL_PAYMENT_REQUIRED"].includes(error.code)) status = 402;
    else if (["DEPLOYMENT_NOT_FOUND", "BUILD_NOT_FOUND", "COMMIT_NOT_FOUND"].includes(error.code)) status = 404;
    else if (error.code === "GITHUB_RATE_LIMITED") status = 429;
    else if (["GITLAB_NOT_CONFIGURED", "GITHUB_NOT_CONFIGURED", "GITEA_NOT_CONFIGURED"].includes(error.code)) status = 503;
    else if (["GITLAB_UNAVAILABLE", "GITLAB_SETUP_FAILED", "GITHUB_UNAVAILABLE", "GITHUB_RESULT_LIMIT", "GITEA_UNAVAILABLE", "GITEA_RESULT_LIMIT", "GITEA_SETUP_FAILED", "PUBLIC_GIT_UNREACHABLE", "PUBLIC_GIT_TIMEOUT"].includes(error.code)) status = 502;
    else if (["GITLAB_REPO_FORBIDDEN", "GITLAB_RECONNECT_REQUIRED", "GITHUB_REPO_FORBIDDEN", "GITHUB_REAUTH_REQUIRED", "GITHUB_NOT_CONNECTED", "GITHUB_RECONNECT_REQUIRED", "GITEA_REPO_FORBIDDEN", "GITEA_WEBHOOK_FORBIDDEN", "GITEA_NOT_CONNECTED", "GITEA_RECONNECT_REQUIRED", "REPO_HOST_FORBIDDEN", "PUBLIC_GIT_HOST_FORBIDDEN", "PUBLIC_GIT_AUTH_REQUIRED", "CUSTOM_DOMAIN_TRIAL_FORBIDDEN", "CUSTOM_DOMAIN_FREE_FORBIDDEN", "AUTO_DEPLOY_FREE_FORBIDDEN", "PREVIEW_AUTH_FREE_FORBIDDEN", "PUBLIC_PORT_FREE_FORBIDDEN", "CLIENT_IP_MODE_FREE_FORBIDDEN", "CLIENT_IP_MODE_UNAVAILABLE", "DEPLOYMENT_QUARANTINED"].includes(error.code)) status = 403;
    else if (["BUILD_IN_PROGRESS", "BUILD_NOT_RUNNING", "CUSTOM_DOMAIN_IN_USE", "SOURCE_MUTATION_BLOCKED", "REPOSITORY_CHANGE_UNSUPPORTED", "DEPLOYMENT_MOVE_BLOCKED", "DEPLOYMENT_MOVE_UNSUPPORTED", "ROLLBACK_BUILD_INVALID", "ROLLBACK_IMAGE_UNAVAILABLE", "COMMIT_DEPLOY_UNSUPPORTED", "QUOTA_EXCEEDED", "GITEA_AUTODEPLOY_UNSUPPORTED", "PUBLIC_PORT_QUOTA", "PUBLIC_PORT_UNAVAILABLE", "ADOPTED_RESOURCE_PROTECTED"].includes(error.code)) status = 409;
    else if (error.code === "PUBLIC_PORT_POOL_EXHAUSTED" || error.code === "ZIP_UPLOAD_NOT_CONFIGURED") status = 503;
    else if (["ZIP_UPLOAD_NOT_FOUND", "ZIP_UPLOAD_DISABLED"].includes(error.code)) status = 404;
    else if (["ZIP_UPLOAD_USED", "MOVE_TO_FREE_PAID_FEATURES"].includes(error.code)) status = 409;
    else if (["CUSTOM_DOMAIN_DNS_NOT_READY", "CUSTOM_DOMAIN_OWNERSHIP_REQUIRED", "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY", "COMMIT_INVALID", "COMMIT_NOT_ON_BRANCH", "COMPOSE_INVALID", "PUBLIC_GIT_BRANCH_NOT_FOUND"].includes(error.code)) status = 422;
    return res.status(status).json({ status: error.message, code: error.code, ...(Array.isArray(error.issues) ? { issues: error.issues } : {}), ...rateLimitExtras(res, error) });
  }
  if (error.name === "CoolifyError") {
    console.error(`[coolify] ${error.status} ${error.message}`, error.body ?? "");
    const mapped = coolifyErrorResponse(error);
    for (const [name, value] of Object.entries(mapped.headers)) res.set?.(name, value);
    return res.status(mapped.status).json(mapped.body);
  }
  console.error("[deploy]", error);
  return res.status(500).json({ status: "Deployment error", code: "DEPLOY_FAILED" });
}

function captureDeployError(error) {
  const result = { status: 500, body: null };
  const response = {
    status(status) { result.status = status; return this; },
    json(body) { result.body = body; return this; },
  };
  deployErrorResponse(response, error);
  return result;
}

function managedDatabaseErrorResponse(res, error) {
  if (error instanceof ManagedDatabaseError) {
    const status = error.code === "DUMP_TOO_LARGE" || error.code === "RESTORE_TOO_LARGE"
      ? 413
      : error.code === "DATABASE_NOT_FOUND" || error.code === "SERVICE_NOT_FOUND" || error.code === "BACKUP_NOT_FOUND" || error.code === "RESTORE_NOT_FOUND"
        || error.code === "DEPLOYMENT_NOT_FOUND" || error.code === "DATABASE_LINK_NOT_FOUND"
      ? 404
      : ["DATABASE_QUOTA_EXCEEDED", "DATABASE_NAME_TAKEN", "BACKUP_ALREADY_ENABLED", "RESTORE_IN_PROGRESS", "DATABASE_NOT_RUNNING", "BACKUP_ALREADY_RUNNING",
        "BACKUP_NOT_RESTORABLE", "PRE_RESTORE_SNAPSHOT_FAILED", "PRE_RESTORE_SNAPSHOT_TIMEOUT", "PRE_RESTORE_SNAPSHOT_WOULD_EVICT",
        "DATABASE_RUNTIME_UNSUPPORTED", "DATABASE_PASSWORD_UNAVAILABLE", "DATABASE_LINKED", "DATABASE_LINK_ENGINE_ONLY", "DATABASE_LINK_APP_NOT_ON_ENGINE",
        "DATABASE_LINK_SERVICE_MISMATCH", "DATABASE_LINK_EXISTS", "DATABASE_LINK_ENV_TAKEN", "DATABASE_LINK_LIMIT"].includes(error.code)
        ? 409
        : error.code === "SERVICE_INACTIVE"
          ? 402
          : error.code === "DATABASE_LINK_OWNER_MISMATCH" ? 403
            : error.code === "ENGINE_BACKUPS_UNAVAILABLE" ? 503
              : 400;
    return res.status(status).json({ status: error.message, code: error.code });
  }
  if (error?.name === "EngineRuntimeError") {
    // Motor hatası yalnız kod taşır (adres, belirteç, gövde yok); yanıta da yalnız kod gider.
    console.error(`[engine-database] ${error.code}`);
    const status = error.status === 409 ? 409 : { ENGINE_TIMEOUT: 504, ENGINE_RUNTIME_DISABLED: 503 }[error.code] ?? 502;
    return res.status(status).json({ status: "Database runtime error", code: error.code });
  }
  if (error.name === "CoolifyError") {
    // Sağlayıcı bazı doğrulama hatalarında gönderilen alanları geri
    // yansıtabiliyor; veritabanı parolasını günlük gövdesine yazma.
    console.error(`[coolify-database] ${error.status} ${error.message}`);
    const mapped = coolifyErrorResponse(error, { unavailableCode: "DATABASE_BACKEND_UNAVAILABLE", unavailableStatus: "Database backend unavailable" });
    for (const [name, value] of Object.entries(mapped.headers)) res.set?.(name, value);
    return res.status(mapped.status).json(mapped.body);
  }
  console.error("[managed-database]", error);
  return res.status(500).json({ status: "Database operation failed", code: "DATABASE_OPERATION_FAILED" });
}

function notifyAdminApiErrorCode(req, error, fallbackCode) {
  if (!req?.user?.id) return Promise.resolve();
  const code = String(error?.code || fallbackCode).slice(0, 80);
  // İstemci kontrollü değerler (yol/gövde) yalnız UUID ise kabul edilir; aksi hâlde dedupe anahtarı çoğaltılamaz, e-postaya ham metin girmez.
  const rawServiceId = normalizeAlertServiceId(error?.serviceId || req.params?.serviceId || req.params?.id || req.body?.serviceId || "");
  const serviceId = rawServiceId === "-" ? "" : rawServiceId;
  const route = `${String(req.method || "").slice(0, 12)} ${String(req.path || "").slice(0, 180)}`;
  return (async () => {
    // Aynı kod + hizmet için 15 dk'da tek e-posta (docs/ops/COOLIFY_LOAD_2026-11-18.md).
    if (!await shouldSendAdminAlert(redisClient, code, serviceId)) return;
    const [account] = await sql`SELECT email FROM users WHERE id=${req.user.id}`;
    await sendAdminOperationalErrorMail({
      code,
      customerEmail: account?.email || req.user.email || "bilinmiyor",
      serviceId,
      poolState: error?.poolState || "API_ERROR",
      // Yalnız yol işleyicisinin sabit neden kodlarından ürettiği kısa not (ham sağlayıcı metni değil).
      poolError: typeof error?.note === "string" ? error.note : "",
      action: route,
    });
  })().catch((mailError) => {
    console.error(`[mail] yönetici hata bildirimi gönderilemedi (${code}): ${mailError.message}`);
  });
}

/** GITHUB_RATE_LIMITED için bekleme süresi: gövdeye retryAfterSeconds/reason ve Retry-After başlığı. */
function rateLimitExtras(res, error) {
  if (error?.code !== "GITHUB_RATE_LIMITED" || !Number.isFinite(error.retryAfterSeconds)) return {};
  res.set?.("Retry-After", String(error.retryAfterSeconds));
  return { retryAfterSeconds: error.retryAfterSeconds, reason: error.reason === "own_budget" ? "own_budget" : "github" };
}

function githubErrorResponse(res, error) {
  if (error instanceof github.GitHubError) {
    const status = error.code === "GITHUB_NOT_CONFIGURED" ? 503
      : error.code === "GITHUB_RATE_LIMITED" ? 429
        : error.code === "GITHUB_UNAVAILABLE" ? 502
          : error.code === "GITHUB_REPO_FORBIDDEN" ? 403
            : 400;
    return res.status(status).json({ status: "GitHub operation failed", code: error.code, ...rateLimitExtras(res, error) });
  }
  console.error("[github]", error);
  return res.status(500).json({ status: "GitHub operation failed", code: "GITHUB_FAILED" });
}

function gitlabErrorResponse(res, error) {
  if (error instanceof gitlab.GitLabError) {
    const status = error.code === "GITLAB_NOT_CONFIGURED" ? 503
      : error.code === "GITLAB_UNAVAILABLE" ? 502
        : ["GITLAB_REPO_FORBIDDEN", "GITLAB_RECONNECT_REQUIRED"].includes(error.code) ? 403
          : 400;
    return res.status(status).json({ status: "GitLab operation failed", code: error.code });
  }
  console.error("[gitlab]", error);
  return res.status(500).json({ status: "GitLab operation failed", code: "GITLAB_FAILED" });
}

function giteaOAuthErrorResponse(res, error) {
  if (error instanceof giteaOAuth.GiteaOAuthError) {
    const status = ["GITEA_NOT_CONFIGURED", "GITEA_SCOPES_UNSUPPORTED", "GITEA_AUTODEPLOY_UNAVAILABLE"].includes(error.code) ? 503
      : error.code === "GITEA_UNAVAILABLE" ? 502
        : ["GITEA_REPO_FORBIDDEN", "GITEA_WEBHOOK_FORBIDDEN", "GITEA_NOT_CONNECTED", "GITEA_RECONNECT_REQUIRED"].includes(error.code) ? 403
          : 400;
    return res.status(status).json({ status: "Gitea operation failed", code: error.code });
  }
  console.error("[gitea-oauth]", error);
  return res.status(500).json({ status: "Gitea operation failed", code: "GITEA_OAUTH_FAILED" });
}

const githubConnectLimiter = rateLimit({
  name: "github-connect",
  max: 10,
  windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
const githubCallbackLimiter = rateLimit({
  name: "github-callback",
  max: 30,
  windowSeconds: 3600,
  keyFrom: clientIp,
});
const gitlabConnectLimiter = rateLimit({
  name: "gitlab-connect", max: 10, windowSeconds: 3600, keyFrom: (req) => req.user.id,
});
const gitlabCallbackLimiter = rateLimit({
  name: "gitlab-callback", max: 30, windowSeconds: 3600, keyFrom: clientIp,
});
const giteaConnectLimiter = rateLimit({
  name: "gitea-connect", max: 10, windowSeconds: 3600, keyFrom: (req) => req.user.id,
});
const giteaCallbackLimiter = rateLimit({
  name: "gitea-callback", max: 30, windowSeconds: 3600, keyFrom: clientIp,
});

const githubPanelRedirect = (result, code) => {
  const base = (process.env.PANEL_URL || CORS_ORIGINS[0] || "http://localhost:5173").replace(/\/+$/, "");
  const url = new URL("/clientarea/deployments/new", base);
  url.searchParams.set("github", result);
  if (code) url.searchParams.set("code", code);
  return url.toString();
};

const gitlabPanelRedirect = (result, code) => {
  const base = (process.env.PANEL_URL || CORS_ORIGINS[0] || "http://localhost:5173").replace(/\/+$/, "");
  const url = new URL("/clientarea/deployments/new", base);
  url.searchParams.set("gitlab", result);
  if (code) url.searchParams.set("code", code);
  return url.toString();
};

const giteaPanelRedirect = (result, code) => {
  const base = (process.env.PANEL_URL || CORS_ORIGINS[0] || "http://localhost:5173").replace(/\/+$/, "");
  const url = new URL("/clientarea/deployments/new", base);
  url.searchParams.set("gitea", result);
  if (code) url.searchParams.set("code", code);
  return url.toString();
};

router.get("/github/status", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", github: await github.status(req.user.id) });
  } catch (error) {
    githubErrorResponse(res, error);
  }
});

router.post("/github/connect", requireAuth, requirePrivilegedAccountUnlock, githubConnectLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", url: await github.startOAuth(req.user.id) });
  } catch (error) {
    githubErrorResponse(res, error);
  }
});

router.get("/github/callback", githubCallbackLimiter, async (req, res) => {
  try {
    const sessionUserId = await activeSessionUser((await refreshTokenFromCookie(req)).token);
    const userId = await github.completeOAuth(req.query.code, req.query.state, sessionUserId);
    void recordMarketingEvent(userId, "github_connected");
    recordServerJourney(userId, "source_connection");
    res.redirect(303, githubPanelRedirect("connected"));
  } catch (error) {
    const code = error instanceof github.GitHubError ? error.code : "GITHUB_FAILED";
    console.error(`[github] callback başarısız: ${code}`);
    res.redirect(303, githubPanelRedirect("error", code));
  }
});

// Depo listeleri yalnız jetonlarda sınırlanır (sağlayıcı API'sini taramak pahalı); panel akışı değişmez.
const agentRepoListLimiter = rateLimit({ name: "agent-repo-list", max: 30, windowSeconds: 60, keyFrom: (req) => req.user.id });
const limitTokenRepoList = (req, res, next) => (req.pat ? agentRepoListLimiter(req, res, next) : next());
const patRepos = (req, repositories) => (req.pat ? publicRepositories(repositories) : repositories);

router.get("/github/repositories", requireAuth, requirePrivilegedAccountUnlock, limitTokenRepoList, async (req, res) => {
  try {
    res.json({ status: "ok", repositories: patRepos(req, await github.listRepositories(req.user.id)) });
  } catch (error) {
    githubErrorResponse(res, error);
  }
});

router.delete("/github", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, async (req, res) => {
  try {
    await github.disconnect(req.user.id);
    res.json({ status: "GitHub disconnected" });
  } catch (error) {
    githubErrorResponse(res, error);
  }
});

router.get("/gitlab/status", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", gitlab: await gitlab.status(req.user.id) });
  } catch (error) {
    gitlabErrorResponse(res, error);
  }
});

router.post("/gitlab/connect", requireAuth, requirePrivilegedAccountUnlock, gitlabConnectLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", url: await gitlab.startOAuth(req.user.id) });
  } catch (error) {
    gitlabErrorResponse(res, error);
  }
});

router.get("/gitlab/callback", gitlabCallbackLimiter, async (req, res) => {
  try {
    const sessionUserId = await activeSessionUser((await refreshTokenFromCookie(req)).token);
    const userId = await gitlab.completeOAuth(req.query.code, req.query.state, sessionUserId);
    recordServerJourney(userId, "source_connection");
    res.redirect(303, gitlabPanelRedirect("connected"));
  } catch (error) {
    const code = error instanceof gitlab.GitLabError ? error.code : "GITLAB_FAILED";
    console.error(`[gitlab] callback başarısız: ${code}`);
    res.redirect(303, gitlabPanelRedirect("error", code));
  }
});

router.get("/gitlab/repositories", requireAuth, requirePrivilegedAccountUnlock, limitTokenRepoList, async (req, res) => {
  try {
    res.json({ status: "ok", repositories: patRepos(req, await gitlab.listRepositories(req.user.id)) });
  } catch (error) {
    gitlabErrorResponse(res, error);
  }
});

router.delete("/gitlab", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, async (req, res) => {
  try {
    await gitlab.disconnect(req.user.id);
    res.json({ status: "GitLab disconnected" });
  } catch (error) {
    gitlabErrorResponse(res, error);
  }
});

router.get("/gitea/status", requireAuth, async (req, res) => {
  try {
    const connectorAllowed = giteaOAuth.isConfigured() && await internalGiteaConnectorAllowed(req.user.id);
    if (!connectorAllowed) return res.json({status:"ok",gitea:{configured:false,connected:false,connectorAllowed:false,autoDeployAvailable:false}});
    res.json({ status: "ok", gitea: {
      ...await giteaOAuth.status(req.user.id), connectorAllowed,
      autoDeployAvailable: connectorAllowed && giteaOAuth.autoDeployConfigured(),
    } });
  }
  catch (error) { giteaOAuthErrorResponse(res, error); }
});

async function requireGiteaConnector(req, res, next) {
  try {
    if (!(await internalGiteaConnectorAllowed(req.user.id))) {
      return res.status(403).json({status:"Gitea access is not enabled for this account",code:"INTERNAL_GIT_ACCESS_FORBIDDEN"});
    }
    if (!giteaOAuth.isConfigured()) {
      return res.status(503).json({ status: "Gitea is not configured", code: "GITEA_NOT_CONFIGURED" });
    }
    next();
  } catch (error) {
    console.error(`[gitea] yetki kontrolü başarısız: ${error.message}`);
    res.status(503).json({ status: "Gitea authorization unavailable", code: "GITEA_UNAVAILABLE" });
  }
}

// A Gitea connection belongs to the signed-in user, not to the unlocked admin
// workspace. Each user authorizes their own Gitea account and repository access.
router.post("/gitea/connect", requireAuth, requireGiteaConnector, requirePrivilegedAccountUnlock, giteaConnectLimiter, async (req, res) => {
  try { res.json({ status: "ok", url: await giteaOAuth.startOAuth(req.user.id, req.body?.allowLegacyAccess === true) }); }
  catch (error) { giteaOAuthErrorResponse(res, error); }
});

router.post("/gitea/token", requireAuth, requireGiteaConnector, giteaConnectLimiter, reqBody(["token"]), async (req, res) => {
  try {
    const connection = await giteaOAuth.connectWithPersonalToken(req.user.id, req.body.token);
    recordServerJourney(req.user.id, "source_connection");
    res.json({ status: "ok", gitea: connection });
  } catch (error) {
    giteaOAuthErrorResponse(res, error);
  }
});

router.get("/gitea/callback", giteaCallbackLimiter, async (req, res) => {
  try {
    const sessionUserId = await activeSessionUser((await refreshTokenFromCookie(req)).token);
    if (!sessionUserId || !giteaOAuth.isConfigured()) throw new giteaOAuth.GiteaOAuthError("GITEA_NOT_CONFIGURED");
    const userId = await giteaOAuth.completeOAuth(req.query.code, req.query.state, sessionUserId);
    void recordMarketingEvent(userId, "gitea_connected");
    recordServerJourney(userId, "source_connection");
    res.redirect(303, giteaPanelRedirect("connected"));
  } catch (error) {
    const code = error instanceof giteaOAuth.GiteaOAuthError ? error.code : "GITEA_OAUTH_FAILED";
    console.error(`[gitea-oauth] callback başarısız: ${code}`);
    res.redirect(303, giteaPanelRedirect("error", code));
  }
});

router.get("/gitea/repositories", requireAuth, requireGiteaConnector, limitTokenRepoList, async (req, res) => {
  try { res.json({ status: "ok", repositories: patRepos(req, await giteaOAuth.listRepositories(req.user.id, {
    category: req.query.category === "public" ? "public" : "account",
    search: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : "",
  })) }); }
  catch (error) { giteaOAuthErrorResponse(res, error); }
});

router.delete("/gitea", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, async (req, res) => {
  try { await giteaOAuth.disconnect(req.user.id); res.json({ status: "Gitea disconnected" }); }
  catch (error) { giteaOAuthErrorResponse(res, error); }
});

/** Dağıtım motoru bağlı mı — panel "yakında" yerine gerçek durumu göstersin. */
router.get("/deployments/status", requireAuth, (req, res) => {
  res.json({
    status: "ok",
    available: coolifyConfigured(),
    githubAvailable: github.isConfigured() && coolifyGitHubConfigured(),
    gitlabAvailable: gitlab.isConfigured(),
  });
});

/**
 * Yeni dağıtım: müşterinin git deposundan konteyner.
 *
 * Kaynak limitleri hizmetin planından geliyor; istemci bunları belirleyemez.
 */
const deploymentCreateLimiter = rateLimit({
  name: "deployment-create", max: (req) => req.user?.role === "admin" ? 30 : 6, windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
const deploymentMutationLimiter = rateLimit({
  name: "deployment-mutation", max: (req) => req.user?.role === "admin" ? 60 : 12, windowSeconds: 600,
  keyFrom: (req) => req.user.id,
});
const environmentMutationLimiter = rateLimit({
  name: "environment-mutation", max: (req) => req.user?.role === "admin" ? 600 : 120, windowSeconds: 3600,
  keyFrom: (req) => req.user.id,
});
const deploymentProviderReadLimiter = rateLimit({
  name: "deployment-provider-read", max: 120, windowSeconds: 60,
  keyFrom: (req) => req.user.id,
});

// New-deployment helper: only reads a bounded package.json from a repository
// the user is already authorized to deploy. It never clones or executes code.
router.post("/deployments/inspect-repository", requireAuth, deploymentProviderReadLimiter, reqBody(["repoUrl"]), async (req, res) => {
  try {
    const result = await inspectRepository(req.user.id, {
      repoUrl: req.body.repoUrl,
      source: req.body.source,
      branch: req.body.branch,
    });
    res.json({ status: "ok", inspection: result });
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "REPOSITORY_INSPECTION_UNAVAILABLE";
    res.status(code.endsWith("FORBIDDEN") ? 403 : 422).json({ status: "Repository inspection failed", code, ...rateLimitExtras(res, error) });
  }
});

// Panel yalnız bayrak açıkken Compose seçeneğini gösterir; sunucu yine de her istekte doğrular.
router.get("/deployments/capabilities", requireAuth, async (req, res) => {
  const paid = zipUploads.isEnabled() ? await zipUploads.hasPaidTier(req.user) : true;
  res.json({ compose: { enabled: composeDeploymentsEnabled(), maxBytes: COMPOSE_LIMITS.maxBytes, maxServices: COMPOSE_LIMITS.maxServices }, zipUpload: zipUploads.capabilities(process.env, { paid }) });
});

router.post("/deployments/repository-branches", requireAuth, deploymentProviderReadLimiter, reqBody(["repoUrl"]), async (req, res) => {
  try {
    const branches = await repositoryBranches(req.user.id, { repoUrl: req.body.repoUrl, source: req.body.source });
    res.json({ branches: [...new Set(branches)] });
  } catch (error) { deployErrorResponse(res, error); }
});

/**
 * Seçilen (accountSubdomain.domain) ya da varsayılan hesap alan adı varsa yeni projeye <etiket>.<alan> atar (Part C).
 * En iyi çaba: hata/zaman aşımı yanıtı bozmaz, proje değişmeden döner. Sınır
 * aşılırsa atama arka planda bitebilir; yanıt o durumda eski hâlini taşır.
 */
async function tryAutoAssignAccountSubdomain(userId, deployment, requested) {
  const optOut = requested === null;
  const label = requested && typeof requested === "object" && !Array.isArray(requested) && typeof requested.label === "string"
    ? requested.label : undefined;
  const domain = requested && typeof requested === "object" && !Array.isArray(requested) && typeof requested.domain === "string"
    ? requested.domain : undefined;
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "AUTO_ASSIGN_TIMEOUT" })), AUTO_ASSIGN_TIMEOUT_MS);
    });
    const assigned = await Promise.race([
      autoAssignAccountSubdomain(userId, deployment.id, { label, domain, optOut }),
      timeout,
    ]);
    return assigned?.deployment ?? deployment;
  } catch (error) {
    // Alan adı günlüğe yazılmaz; yalnız hata türü.
    console.warn(`[account-domains] otomatik alt alan adı atanamadı: ${error?.code ?? error?.name ?? "hata"}`);
    return deployment;
  } finally {
    clearTimeout(timer);
  }
}

// Jeton istekleri için proje oluşturma/alan adı ön katmanları (onaydan ÖNCE; bkz. agent-project-routes.js).
const { tokenCreateGuard, tokenDomainGuard, tokenDomainBodyGuard } = createAgentProjectGuards({
  findService,
  countDeployments: async (userId, serviceId) => (await withUser(userId, (tx) => tx`SELECT count(*)::int AS count FROM deployments WHERE service_id = ${serviceId}`))[0].count,
  setCustomDomain,
  deployErrorResponse,
  resourceUserId,
});
// Jeton yanıtlarında sağlayıcı iç alanları (Coolify kimlikleri, webhook gizli özeti) çıkarılır.
const patDeployment = (req, deployment) => (req.pat ? stripInternalDeploymentFields(deployment) : deployment);

router.post("/services/:id/deployments", requireAuth, requirePrivilegedAccountUnlock, deploymentCreateLimiter, reqBody(["repoUrl"]), tokenCreateGuard, requireApproval, async (req, res) => {
  let idempotencyClaim = null;
  try {
    idempotencyClaim = await claimIdempotencyRequest(
      req.user.id,
      `deployment-create:${req.params.id}`,
      req.get("Idempotency-Key"),
      { serviceId: req.params.id, body: req.body },
    );
    if (idempotencyClaim?.replay) {
      return res.status(idempotencyClaim.status).json(idempotencyClaim.body);
    }
    let deployment = await createDeployment(resourceUserId(req), req.params.id, req.body);
    // Jeton: hesap alan adından otomatik alt alan adı atanmaz (yönlendirme yalnız set_domain onayıyla değişir).
    deployment = await tryAutoAssignAccountSubdomain(resourceUserId(req), deployment, req.pat ? null : req.body?.accountSubdomain);
    const firstBuild = await startFirstBuild(resourceUserId(req), deployment, runDeploy, console, markFirstBuildNotStarted);
    const body = {
      status: firstBuild.buildStarted ? "Deployment created and build started" : "Deployment created",
      deployment: patDeployment(req, firstBuild.deployment),
      buildStarted: firstBuild.buildStarted,
      ...(firstBuild.buildStartError ? { buildStartError: firstBuild.buildStartError } : {}),
    };
    await completeIdempotencyRequest(req.user.id, idempotencyClaim, 201, body);
    void recordMarketingEvent(req.user.id, "deployment_created", deployment.id);
    recordServerJourney(req.user.id, "deployment_creation");
    res.status(201).json(body);
  } catch (error) {
    if (error instanceof IdempotencyError) {
      const status = error.code === "IDEMPOTENCY_KEY_INVALID" ? 400 : 409;
      return res.status(status).json({ status: error.message, code: error.code });
    }
    const failure = captureDeployError(error);
    await completeIdempotencyRequest(req.user.id, idempotencyClaim, failure.status, failure.body, true)
      .catch((saveError) => console.error("[idempotency] dağıtım yanıtı saklanamadı:", saveError.message));
    return res.status(failure.status).json(failure.body);
  }
});

const customerBuildUsage=makeBuildResourceUsage({getBuild,loadUsage:(range,options)=>loadContainerUsage(options.containerName,options)});
router.get("/deployments/:id/builds/:buildId/resource-usage",requireAuth,requirePrivilegedAccountUnlock,deploymentProviderReadLimiter,async(req,res)=>{
 try{res.json({buildUsage:await customerBuildUsage(resourceUserId(req),req.params.id,req.params.buildId)})}
 catch(error){if(error instanceof DeployError)return res.status(404).json({code:error.code});sendResourceMonitorFailure(res,error)}
});

router.get("/deployments/:id", requireAuth, requirePrivilegedAccountUnlock, async (req, res) => {
  try {
    let deployment = await findDeployment(resourceUserId(req), req.params.id);
    if (!deployment) {
      return res.status(404).json({ status: "Deployment not found", code: "DEPLOYMENT_NOT_FOUND" });
    }
    // Coolify'da elle değişen adresler (dış ağ, özel alan adı…): kısa zaman aşımı, hata olursa DB satırı.
    deployment = await reconcileDeploymentDrift(resourceUserId(req), deployment);
    // Proje paylaşımında kaynak anahtarı/webhook özeti gibi iç alanlar gösterilmez.
    if (req.deploymentShareRole) for (const field of ["source_webhook_secret_hash", "source_deploy_key_id", "coolify_private_key_uuid"]) delete deployment[field];
    res.json({ status: "ok", deployment });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Görünen proje adı ile git deposu/dalını güvenli biçimde günceller. */
router.patch("/deployments/:id", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["name", "repoUrl"]), async (req, res) => {
  try {
    const deployment = await updateDeployment(resourceUserId(req), req.params.id, req.body);
    res.json({ status: "Deployment updated", deployment });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Dağıtımı aynı müşterinin başka bir etkin konteyner hizmetine taşır. */
router.patch("/deployments/:id/service", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["serviceId"]), async (req, res) => {
  try {
    const deployment = await moveDeployment(resourceUserId(req), req.params.id, req.body.serviceId);
    res.json({ status: "Deployment moved", deployment });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Derlemeyi tetikler (yeniden dağıt). */
router.post("/deployments/:id/deploy", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, requireApproval, async (req, res) => {
  try {
    const deployment = await runDeploy(resourceUserId(req), req.params.id, {
      force: req.body?.force === true,
    });
    res.json({ status: "Deployment triggered", deployment });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Seçili dalda yapılan push'ların otomatik olarak yayınlanmasını aç/kapat. */
router.patch("/deployments/:id/auto-deploy", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["enabled"]), async (req, res) => {
  if (typeof req.body.enabled !== "boolean") {
    return res.status(400).json({ status: "enabled must be boolean", code: "AUTO_DEPLOY_INVALID" });
  }
  try {
    res.json({ status: "Auto-deploy updated", deployment: await setAutoDeploy(resourceUserId(req), req.params.id, req.body.enabled) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

// Son derleme ön kontrolü (build-preflight-gate.js): bulgu kodları, TR/EN mesaj ve uygulanan otomatik düzeltmeler.
router.get("/deployments/:id/preflight", requireAuth, requirePrivilegedAccountUnlock, async (req, res) => {
  try {
    const deployment = await findDeployment(resourceUserId(req), req.params.id);
    if (!deployment) return res.status(404).json({ status: "Deployment not found", code: "DEPLOYMENT_NOT_FOUND" });
    const { readBuildPreflight } = await import("./lib/build-preflight-gate.js");
    res.json({ status: "ok", preflight: await readBuildPreflight(deployment.id) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.get("/deployments/:id/runtime-diagnosis", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try { res.json({ diagnosis: await getRuntimeDiagnosis(resourceUserId(req), req.params.id) }); }
  catch (error) { deployErrorResponse(res, error); }
});

router.get("/deployments/:id/security", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try {
    const result = await getDeploymentSecurity(resourceUserId(req), req.params.id);
    if (!result.found) return res.status(404).json({ code: "DEPLOYMENT_NOT_FOUND" });
    res.json({ status: "ok", security: { latest: result.latest, history: result.history } });
  } catch (error) { deployErrorResponse(res, error); }
});

router.get("/deployments/:id/build-settings", requireAuth, requirePrivilegedAccountUnlock, async (req, res) => {
  try { res.json({ status: "ok", settings: await getDeploymentBuildSettings(resourceUserId(req), req.params.id) }); }
  catch (error) { deployErrorResponse(res, error); }
});
router.put("/deployments/:id/dependency-patch", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try { res.json({ status: "ok", ...await setDependencyPatch(resourceUserId(req), req.params.id, req.body?.enabled) }); }
  catch (error) { deployErrorResponse(res, error); }
});
router.patch("/deployments/:id/build-settings", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try { res.json({ status: "Build settings saved", settings: await updateDeploymentBuildSettings(resourceUserId(req), req.params.id, req.body) }); }
  catch (error) { deployErrorResponse(res, error); }
});

const previewAuth=makePreviewAuth({findDeployment,getApplication:(_uuid,d)=>applicationView(d),setAuth:(_uuid,settings,d)=>applyPreviewAuth(d,settings),restartApplication:(uuid,d)=>isEngine(d)?null:coolifyRestartApplication(uuid),baseDomain:coolifyBaseDomain});
const previewAuthFailure=(res,error)=>res.status(error instanceof PreviewAuthError?error.status:503).json({code:error instanceof PreviewAuthError?error.code:"PREVIEW_AUTH_UNAVAILABLE"});
router.get("/deployments/:id/preview-auth",requireAuth,requirePrivilegedAccountUnlock,deploymentProviderReadLimiter,async(req,res)=>{
 try{res.json({previewAuth:await previewAuth.get(resourceUserId(req),req.params.id)})}catch(error){previewAuthFailure(res,error)}
});
async function requirePaidDeploymentFeature(req, res, code, message) {
  const deployment = await findDeployment(resourceUserId(req), req.params.id);
  if (deployment?.plan_id === "container-free") {
    res.status(403).json({ status: message, code });
    return false;
  }
  return true;
}

router.patch("/deployments/:id/preview-auth",requireAuth,requirePrivilegedAccountUnlock,requireAccountReauth,deploymentMutationLimiter,async(req,res)=>{
 try{
   if (req.body?.enabled !== false && !(await requirePaidDeploymentFeature(req, res, "PREVIEW_AUTH_FREE_FORBIDDEN", "Önizleme şifre koruması Studio ve üzeri paketlerde açılır."))) return;
   res.json({previewAuth:await previewAuth.set(resourceUserId(req),req.params.id,req.body)})
 }catch(error){previewAuthFailure(res,error)}
});

router.patch("/deployments/:id/exposure", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["exposure"]), async (req, res) => {
  try {
    res.json({ status: "Access updated", deployment: await setDeploymentExposure(resourceUserId(req), req.params.id, req.body.exposure) });
  } catch (error) { deployErrorResponse(res, error); }
});

// Genel IP'de ayrılmış TCP/UDP port yuvası: konteyner gerçek istemci IP'sini header'sız görür.
const publicPorts = makePublicPorts({ findDeployment, assertOperable: assertServiceOperable, withUser, DeployError });
router.get("/deployments/:id/public-port", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try { res.json({ publicPort: await publicPorts.get(resourceUserId(req), req.params.id), available: publicPorts.available() }); }
  catch (error) { deployErrorResponse(res, error); }
});
router.put("/deployments/:id/public-port", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["targetPort"]), async (req, res) => {
  try {
    if (!(await requirePaidDeploymentFeature(req, res, "PUBLIC_PORT_FREE_FORBIDDEN", "Özel TCP/UDP port yönlendirmesi Studio ve üzeri paketlerde açılır."))) return;
    res.json({ status: "Public port assigned", publicPort: await publicPorts.assign(resourceUserId(req), req.params.id, req.body) });
  }
  catch (error) { deployErrorResponse(res, error); }
});
router.delete("/deployments/:id/public-port", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try { res.json({ status: "Public port released", released: await publicPorts.release(resourceUserId(req), req.params.id) }); }
  catch (error) { deployErrorResponse(res, error); }
});

// Kalıcı depolama (named volume): durum Coolify'dadır; değişiklik bir sonraki dağıtımda uygulanır.
const deploymentStorage = makeDeploymentStorage({ findDeployment, assertOperable: assertServiceOperable, coolify: coolifyClient, DeployError });
router.get("/deployments/:id/storage", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try { res.json({ storage: await deploymentStorage.get(resourceUserId(req), req.params.id) }); }
  catch (error) { deployErrorResponse(res, error); }
});
router.put("/deployments/:id/storage", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["mountPath"]), async (req, res) => {
  try { res.json({ status: "Storage saved", storage: await deploymentStorage.set(resourceUserId(req), req.params.id, req.body) }); }
  catch (error) { deployErrorResponse(res, error); }
});
router.delete("/deployments/:id/storage", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["confirm"]), async (req, res) => {
  try { res.json({ status: "Storage removed", storage: await deploymentStorage.remove(resourceUserId(req), req.params.id, req.body) }); }
  catch (error) { deployErrorResponse(res, error); }
});

// Şeffaf web istemci IP'si: TRANSPARENT'ta konteyner istemci IP'sini kaynak adreste görür (migration 128).
const clientIpMode = makeClientIpMode({ findDeployment, assertOperable: assertServiceOperable, withUser, applyMode: applyClientIpMode, DeployError });
router.get("/deployments/:id/client-ip-mode", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try { res.json({ clientIpMode: await clientIpMode.get(resourceUserId(req), req.params.id) }); }
  catch (error) { deployErrorResponse(res, error); }
});
router.put("/deployments/:id/client-ip-mode", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["mode"]), async (req, res) => {
  try { res.json({ status: "Client IP mode updated", clientIpMode: await clientIpMode.set(resourceUserId(req), req.params.id, req.body) }); }
  catch (error) { deployErrorResponse(res, error); }
});

/** Ücretli/bağış hizmetlerinde çıplak alan adı ve www birlikte etkinleşir. */
router.post("/deployments/:id/domain/verification", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["domain"]), tokenDomainBodyGuard, async (req, res) => {
  try {
    const verification = await prepareCustomDomainVerification(
      resourceUserId(req),
      req.params.id,
      req.body.domain,
      { includeWww: req.body.includeWww },
    );
    res.json({ status: "Domain verification prepared", verification });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.patch("/deployments/:id/domain", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["domain"]), tokenDomainGuard, requireApproval, async (req, res) => {
  try {
    const deployment = await setCustomDomain(resourceUserId(req), req.params.id, req.body.domain, { includeWww: req.body.includeWww });
    res.json({ status: "Custom domain updated", deployment: patDeployment(req, deployment) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.get("/domains/connections", requireAuth, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json(await listCustomDomainConnections(resourceUserId(req)));
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.post("/domains/connections/:deploymentId/check", requireAuth, publicExposureAdminOnly, deploymentMutationLimiter, async (req, res) => {
  try {
    res.json(await checkCustomDomainConnection(resourceUserId(req), req.params.deploymentId));
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

const ACCOUNT_DOMAIN_STATUS = {
  ACCOUNT_DOMAIN_INVALID: 400,
  ACCOUNT_SUBDOMAIN_INVALID: 400,
  ACCOUNT_BASE_LABEL_INVALID: 400,
  ACCOUNT_BASE_LABEL_RESERVED: 400,
  ACCOUNT_DOMAIN_NOT_FOUND: 404,
  ACCOUNT_DOMAIN_LIMIT: 409,
  ACCOUNT_DOMAIN_IN_USE: 409,
  ACCOUNT_DOMAIN_EXISTS: 409,
  ACCOUNT_DOMAIN_NOT_VERIFIED: 409,
  ACCOUNT_DOMAIN_OWNERSHIP_NOT_READY: 409,
  ACCOUNT_DOMAIN_HAS_PROJECTS: 409,
};

function accountDomainErrorResponse(res, error) {
  if (error instanceof AccountDomainError) {
    return res.status(ACCOUNT_DOMAIN_STATUS[error.code] ?? 400).json({ status: error.message, code: error.code });
  }
  return deployErrorResponse(res, error);
}

router.get("/account-domains", requireAuth, domainReadLimiter, async (req, res) => {
  try {
    res.json(await listAccountDomains(resourceUserId(req)));
  } catch (error) { accountDomainErrorResponse(res, error); }
});

router.post("/account-domains", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["domain"]), async (req, res) => {
  try {
    res.status(201).json({ domain: await createAccountDomain(resourceUserId(req), req.body.domain, { baseLabel: req.body.baseLabel }) });
  } catch (error) { accountDomainErrorResponse(res, error); }
});

router.post("/account-domains/:id/verify", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try {
    res.json({ domain: await verifyAccountDomain(resourceUserId(req), req.params.id) });
  } catch (error) { accountDomainErrorResponse(res, error); }
});

router.patch("/account-domains/:id", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try {
    const hasAutoAssign = req.body && "autoAssign" in req.body;
    const hasBaseLabel = req.body && "baseLabel" in req.body;
    if (!hasAutoAssign && !hasBaseLabel) {
      return res.status(400).json({ status: "autoAssign ya da baseLabel gerekli", code: "ACCOUNT_DOMAIN_INVALID" });
    }
    let domain;
    // Önce taban (doğrulamayı yapar), sonra varsayılan bayrağı; ikincisi başarısızsa taban zaten değişmiş olabilir.
    if (hasBaseLabel) domain = await setAccountDomainBaseLabel(resourceUserId(req), req.params.id, req.body.baseLabel);
    if (hasAutoAssign) domain = await setAccountDomainAutoAssign(resourceUserId(req), req.params.id, req.body.autoAssign);
    res.json({ domain });
  } catch (error) { accountDomainErrorResponse(res, error); }
});

router.delete("/account-domains/:id", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try {
    await deleteAccountDomain(resourceUserId(req), req.params.id);
    res.status(204).end();
  } catch (error) { accountDomainErrorResponse(res, error); }
});

// ------------------------------------------- DNS sağlayıcı tespiti + otomatik kurulum ---
// Sözleşme: docs/CUSTOM_DOMAINS_DESIGN.md Part D. cloudflareToken yalnız bellekte tek istekte
// kullanılır: günlüğe, hata yanıtına, idempotency deposuna yazılmaz (bu uçlarda idempotency yok).

const DNS_ERROR_STATUS = {
  DNS_PROVIDER_LOOKUP_FAILED: 502,
  DNS_AUTOSETUP_UNSUPPORTED: 409,
  DNS_TARGET_INVALID: 400,
  CLOUDFLARE_TOKEN_INVALID: 400,
  CLOUDFLARE_ZONE_NOT_FOUND: 404,
  CLOUDFLARE_PERMISSION_DENIED: 403,
  DNS_RECORD_CONFLICT: 409,
  DNS_PROVIDER_ERROR: 502,
  DNS_CHECK_NO_CHALLENGE: 409,
};

function dnsErrorResponse(res, error) {
  if (error instanceof DnsProviderError) {
    const body = { status: error.message, code: error.code };
    if (error.conflicts) body.conflicts = error.conflicts;
    return res.status(DNS_ERROR_STATUS[error.code] ?? 400).json(body);
  }
  if (error instanceof CustomDomainError) return res.status(400).json({ status: error.message, code: error.code });
  return accountDomainErrorResponse(res, error);
}

router.get("/dns/provider", requireAuth, domainReadLimiter, async (req, res) => {
  try {
    res.json(await lookupDnsProvider(resourceUserId(req), String(req.query.domain ?? "")));
  } catch (error) { dnsErrorResponse(res, error); }
});

router.post("/dns/auto-setup", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["target", "method"]), async (req, res) => {
  const input = req.body;
  // Token yerel değişkene alınıp istek gövdesinden silinir: sonraki middleware/günlük göremez.
  req.body = { ...input, cloudflareToken: undefined };
  try {
    res.json(await applyAutoSetup(resourceUserId(req), input));
  } catch (error) { dnsErrorResponse(res, error); }
});

// Canlı DNS izleme salt okunurdur; deploy ile paylaşılan mutasyon limitini tüketmez.
const dnsCheckLimiter = rateLimit({
  name: "dns-check", max: 90, windowSeconds: 600, keyFrom: (req) => req.user.id,
});
router.post("/dns/check", requireAuth, dnsCheckLimiter, reqBody(["target"]), async (req, res) => {
  try {
    res.json(await checkTarget(resourceUserId(req), req.body));
  } catch (error) { dnsErrorResponse(res, error); }
});

router.post("/dns/domain-connect/start", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["target"]), async (req, res) => {
  try {
    res.json(await startDomainConnect(resourceUserId(req), req.body));
  } catch (error) { dnsErrorResponse(res, error); }
});

router.post("/account-domains/:id/assign", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, reqBody(["deploymentId"]), async (req, res) => {
  try {
    res.json(await assignAccountSubdomain(resourceUserId(req), req.params.id, {
      deploymentId: req.body.deploymentId, label: req.body.label,
    }));
  } catch (error) { accountDomainErrorResponse(res, error); }
});

router.delete("/deployments/:id/domain", requireAuth, publicExposureAdminOnly, requirePrivilegedAccountUnlock, deploymentMutationLimiter, requireApproval, async (req, res) => {
  try {
    const deployment = await removeCustomDomain(resourceUserId(req), req.params.id);
    res.json({ status: "Custom domain removed", deployment: patDeployment(req, deployment) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/**
 * Başlat / durdur / yeniden başlat.
 *
 * Express 5 yol tanımında satır içi düzenli ifadeyi (`:action(a|b)`)
 * desteklemiyor; üç ayrı yol hem çalışıyor hem daha okunur.
 */
for (const action of ["start", "stop", "restart"]) {
  router.post(`/deployments/:id/${action}`, requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
    try {
      const deployment = await controlDeployment(resourceUserId(req), req.params.id, action, { byUser: true });
      res.json({ status: `Deployment ${action}`, deployment });
    } catch (error) {
      deployErrorResponse(res, error);
    }
  });
}

/** Coolify'daki gerçek durumu okuyup kaydı tazeler. */
router.post("/deployments/:id/sync", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", deployment: await coalescedStatusSync(resourceUserId(req), req.params.id) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

const workspaceLimiter=rateLimit({name:"container-workspace",max:600,windowSeconds:60,keyFrom:req=>req.user.id});
const workspaceWriteLimiter=rateLimit({name:"container-workspace-files",max:30,windowSeconds:60,keyFrom:req=>req.user.id});
router.post("/deployments/:id/workspace",requireAuth,requirePrivilegedAccountUnlock,workspaceLimiter,async(req,res)=>{
  try {
    const input=workspaceBody(req.body?.action,req.body);
    const item=await workspaceTarget(resourceUserId(req),req.params.id);
    if(input.action==="authorize")return requireAccountReauth(req,res,async()=>{
      try{res.json(await authorizeWorkspace(req.user.id,item));}catch{res.status(503).json({code:"WORKSPACE_UNAVAILABLE"});}
    });
    await checkWorkspaceTicket(req.user.id,item,req.body?.workspaceToken);
    const execute=async()=>{try{res.json(await workspaceAction(req.user.id,item,input));}catch(error){res.status(error instanceof WorkspaceError?error.status:503).json({code:error instanceof WorkspaceError?error.code:"WORKSPACE_UNAVAILABLE"});}};
    if(["upload","mkdir","delete"].includes(input.action))return workspaceWriteLimiter(req,res,execute);
    return execute();
  }catch(error){res.status(error instanceof WorkspaceError?error.status:503).json({code:error instanceof WorkspaceError?error.code:"WORKSPACE_UNAVAILABLE"});}
});

router.get("/deployments/:id/logs", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, deploymentProviderReadLimiter, async (req, res) => {
  try {
    const lines = Math.min(Number(req.query.lines) || 200, 1000);
    res.json({ status: "ok", logs: redactRuntimeLogs(await deploymentLogs(resourceUserId(req), req.params.id, lines)) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

registerLogArchiveRoutes(router, {
  guards: [requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, deploymentProviderReadLimiter],
  findDeployment, resourceUserId,
});

router.get("/deployments/:id/traffic", requireAuth, requirePrivilegedAccountUnlock, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(Number(req.query.days) || 30, 90));
    const [row] = await sql`
      SELECT customer_deployment_traffic_report(${resourceUserId(req)}::uuid, ${req.params.id}::uuid, ${days}) AS traffic
    `;
    res.json({ status: "ok", traffic: row?.traffic ?? { days, total_requests: 0, unique_ips: 0, countries: [], daily: [] } });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/**
 * Derleme geçmişi. Panel bunu hem "hangi commit yayında" hem de
 * "ne kadar sürdü" bilgisi için kullanıyor.
 */
router.get("/deployments/:id/builds", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", builds: await listBuilds(resourceUserId(req), req.params.id, req.query) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.post("/deployments/:id/builds/:buildId/cancel", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", deployment: await cancelBuild(resourceUserId(req), req.params.id, req.params.buildId) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Yalnız sunucuda imajı hâlâ bulunan eski commit'ler geri dönüşe açılır. */
router.get("/deployments/:id/rollback-options", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try {
    const options = await rollbackOptionsForPanel(
      () => listRollbackOptions(resourceUserId(req), req.params.id),
      { isTransient: coolifyApi.isTransientCoolifyError, warn: console.warn },
    );
    res.json({ status: "ok", options });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.get("/deployments/:id/commit-status", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  const refresh = req.query.refresh === "1";
  // Panelin 3 dakikalık yoklaması "arka plan" payını kullanır; elle yenileme etkileşimlidir.
  const read = () => deploymentCommitStatus(resourceUserId(req), req.params.id, { refresh });
  try { res.json({ status: "ok", ...await (refresh ? read() : github.runInBackground(read)) }); }
  catch (error) { deployErrorResponse(res, error); }
});

/** Bağlı kaynak sağlayıcısındaki dalın son commit'leri. */
router.get("/deployments/:id/repository-commits", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", commits: await listRepositoryCommits(resourceUserId(req), req.params.id) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Bağlı kaynak sağlayıcısındaki dallar. */
router.get("/deployments/:id/repository-branches", requireAuth, requirePrivilegedAccountUnlock, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", branches: await listRepositoryBranches(resourceUserId(req), req.params.id) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Hazır imaj olmasa da seçilen commit'i kaynaktan yeniden derleyip yayınlar. */
router.post("/deployments/:id/repository-commits/:sha/deploy", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, requireApproval, async (req, res) => {
  try {
    const deployment = await deployRepositoryCommit(resourceUserId(req), req.params.id, req.params.sha);
    res.json({ status: "Commit deployment triggered", deployment });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Seçilen geçmiş build'in elde tutulan imajını yeniden yayına alır. */
router.post("/deployments/:id/builds/:buildId/rollback", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, requireApproval, async (req, res) => {
  try {
    const deployment = await rollbackBuild(resourceUserId(req), req.params.id, req.params.buildId);
    res.json({ status: "Rollback triggered", deployment });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/** Tek derlemenin kaydı — asıl kayıt metni burada. */
router.get("/deployments/:id/builds/:buildId", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json({
      status: "ok",
      build: await getBuild(resourceUserId(req), req.params.id, req.params.buildId),
    });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

// ── Proje yedekleri (PROJECT_BACKUPS_ENABLED; kapalıyken 404 FEATURE_DISABLED) ──
// Ayar (env + derleme ayarı + commit) anlık görüntüleri ve dosya (volume) yedekleri. Geri yükleme yeniden kimlik
// doğrulama ve X-Confirm-Deployment = proje adı ister. Veritabanı yedekleri /managed-databases altındadır.
function projectBackupErrorResponse(res, error) {
  if (error instanceof ProjectBackupError) return res.status(error.status).json({ status: error.message, code: error.code, ...error.extra });
  return deployErrorResponse(res, error);
}
const projectBackupReadLimiter = rateLimit({ name: "project-backup-read", max: 60, windowSeconds: 600, keyFrom: (req) => req.user.id });
const projectBackupWriteLimiter = rateLimit({ name: "project-backup-write", max: 10, windowSeconds: 600, keyFrom: (req) => req.user.id });
const projectRestoreLimiter = rateLimit({ name: "project-backup-restore", max: 5, windowSeconds: 3600, keyFrom: (req) => req.user.id });

router.get("/deployments/:id/backups", requireAuth, requirePrivilegedAccountUnlock, projectBackupReadLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try { res.json({ status: "ok", ...(await projectBackups.list(resourceUserId(req), req.params.id)) }); }
  catch (error) { projectBackupErrorResponse(res, error); }
});

router.post("/deployments/:id/backups", requireAuth, requirePrivilegedAccountUnlock, projectBackupWriteLimiter, async (req, res) => {
  try { res.status(201).json({ status: "ok", snapshot: await projectBackups.createSnapshot(resourceUserId(req), req.params.id) }); }
  catch (error) { projectBackupErrorResponse(res, error); }
});

router.post("/deployments/:id/backups/config/:snapshotId/restore", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, projectRestoreLimiter, requireApproval, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const restore = await projectBackups.restoreSnapshot(resourceUserId(req), req.params.id, req.params.snapshotId, { confirmation: req.get("x-confirm-deployment") });
    res.json({ status: "ok", restore });
  } catch (error) { projectBackupErrorResponse(res, error); }
});

router.post("/deployments/:id/backups/volumes/restore", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, projectRestoreLimiter, requireApproval, async (req, res) => {
  try {
    const request = await projectBackups.requestVolumeRestore(resourceUserId(req), req.params.id, {
      volume: req.body?.volume, stamp: req.body?.stamp, confirmation: req.get("x-confirm-deployment"),
    });
    res.status(202).json({ status: "ok", request });
  } catch (error) { projectBackupErrorResponse(res, error); }
});

/**
 * Ortam değişkenleri. Node servisleri için asıl kritik yer burası:
 * veritabanı adresi, API anahtarı gibi değerler olmadan servis çalışmaz.
 */
// PAT istekleri ortam değişkeni DEĞERİ görmez: value yerine has_value döner.
const patEnvs = (req, envs) => (req.pat ? stripEnvValues(envs) : envs);

router.get("/deployments/:id/envs", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, deploymentProviderReadLimiter, async (req, res) => {
  try {
    res.json({ status: "ok", envs: patEnvs(req, await listEnv(resourceUserId(req), req.params.id)) });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.post("/deployments/:id/envs/apply", requireAuth, requirePrivilegedAccountUnlock, deploymentMutationLimiter, requireApproval, async (req,res) => {
  try {res.json({deployment:await applyRuntimeEnvironment(resourceUserId(req),req.params.id)});}
  catch(error){deployErrorResponse(res,error);}
});

router.post("/deployments/:id/envs", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, environmentMutationLimiter, reqBody(["key"]), requireApproval, async (req, res) => {
  try {
    const result = await setEnvVar(resourceUserId(req), req.params.id, req.body.key, req.body.value, req.body.buildTime);
    // Değeri yanıtta geri döndürmüyoruz; sır olabilir.
    res.status(201).json({
      status: "Environment variable saved",
      ...result,
      key: req.body.key,
      envs: patEnvs(req, await listEnv(resourceUserId(req), req.params.id)),
    });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

/**
 * Toplu ortam değişkeni — panelden `.env` dosyası yüklendiğinde kullanılıyor.
 *
 * Tek tek göndermek yerine tek istek: on beş değişkenli bir dosya on beş
 * ayrı isteğe bölündüğünde yarısı geçip yarısı kalabiliyordu.
 */
router.post("/deployments/:id/envs/bulk", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, environmentMutationLimiter, reqBody(["vars"]), requireApproval, async (req, res) => {
  try {
    const result = await setEnvBulk(resourceUserId(req), req.params.id, req.body.vars);
    res.status(201).json({
      status: "Environment variables saved",
      ...result,
      envs: patEnvs(req, await listEnv(resourceUserId(req), req.params.id)),
    });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.delete("/deployments/:id/envs/:envUuid", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, environmentMutationLimiter, requireApproval, async (req, res) => {
  try {
    await removeEnvVar(resourceUserId(req), req.params.id, req.params.envUuid);
    res.json({
      status: "Environment variable removed",
      envs: patEnvs(req, await listEnv(resourceUserId(req), req.params.id)),
    });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

router.delete("/deployments/:id", requireAuth, requirePrivilegedAccountUnlock, requireAccountReauth, deploymentMutationLimiter, async (req, res) => {
  try {
    await removeDeployment(resourceUserId(req), req.params.id);
    res.json({ status: "Deployment removed" });
  } catch (error) {
    deployErrorResponse(res, error);
  }
});

// --------------------------------------------------------------- destek ---

const ticketCreateLimiter = rateLimit({
  name: "ticket-create", max: 10, windowSeconds: 3600,
  keyFrom: (req) => `${req.user.id}:${clientIp(req)}`,
});
const ticketReplyLimiter = rateLimit({
  name: "ticket-reply", max: 30, windowSeconds: 600,
  keyFrom: (req) => `${req.user.id}:${req.params.id}`,
});
const ticketAttachmentLimiter = rateLimit({
  name: "ticket-attachment", max: 20, windowSeconds: 600,
  keyFrom: (req) => `${req.user.id}:${req.params.id}`,
});

router.get("/tickets", requireAuth, async (req, res) => {
  try {
    res.json({ status: "ok", tickets: await listTickets(req.user.id) });
  } catch (error) {
    console.error("[tickets] listeleme başarısız", error);
    res.status(500).json({ status: "Error", code: "TICKETS_UNAVAILABLE" });
  }
});

const suspendedTicketIpLimiter = rateLimit({ name: "suspended-ticket-ip", max: 5, windowSeconds: 3600, keyFrom: clientIp });
const suspendedTicketUserLimiter = rateLimit({
  name: "suspended-ticket-user",
  max: 2,
  windowSeconds: 86400,
  keyFrom: (req) => verifySuspendedSupportToken(req.body?.supportToken)?.sub || clientIp(req),
});

router.post(
  "/auth/suspended-ticket",
  suspendedTicketIpLimiter,
  suspendedTicketUserLimiter,
  reqBody(["supportToken", "subject", "message"]),
  async (req, res) => {
    const appealProblem = suspendedAppealProblem(req.body);
    if (appealProblem) return res.status(400).json({ status: "Invalid appeal", code: appealProblem });
    const tokenPayload = verifySuspendedSupportToken(req.body.supportToken);
    if (!tokenPayload) {
      return res.status(401).json({ status: "Invalid or expired support token", code: "SUPPORT_TOKEN_INVALID" });
    }
    try {
      const user = await admin.getUser(tokenPayload.sub);
      if (!user || user.status !== "SUSPENDED") {
        return res.status(403).json({ status: "Account is not suspended", code: "ACCOUNT_NOT_SUSPENDED" });
      }
      const ticket = await createTicket(
        user.id,
        {
          department: "TECHNICAL",
          priority: "NORMAL",
          subject: String(req.body.subject || "").trim().slice(0, 140),
          message: String(req.body.message || "").trim().slice(0, 4000),
        },
        { customerEmail: user.email },
      );
      res.status(201).json({ status: "Ticket created", ticket: { id: ticket.id, subject: ticket.subject } });
    } catch (error) {
      if (error instanceof TicketError) {
        return res.status(400).json({ status: error.message, code: error.code });
      }
      console.error("[tickets] askıdaki hesap destek talebi hatası", error);
      res.status(500).json({ status: "Error", code: "TICKET_CREATE_FAILED" });
    }
  },
);

const mcpFeedbackLimiter = rateLimit({
  name: "mcp-feedback", max: 10, windowSeconds: 600,
  keyFrom: (req) => `${req.user.id}:${clientIp(req)}`,
});

// AI-ilk geri bildirim (MCP report_to_deployvera): destek talebinden ayrı etiketlenir (source=MCP, mcp-feedback),
// tekilleştirilir ve hız sınırlıdır. PAT/OAuth `support` kapsamı gerekir (personal-access-tokens.js izin listesi).
router.post("/mcp-feedback", requireAuth, mcpFeedbackLimiter, async (req, res) => {
  try {
    const { ticket, duplicate } = await submitMcpFeedback(req.user.id, req.body || {}, {
      customerEmail: req.user.email,
      audit: (event) => console.info(`[mcp-feedback] ${JSON.stringify({ user: req.user.id, ...event })}`),
    });
    res.status(duplicate ? 200 : 201).json({
      status: duplicate ? "Duplicate feedback" : "Feedback received",
      duplicate,
      ticket: { id: ticket.id, number: ticket.number },
    });
  } catch (error) {
    if (error instanceof FeedbackError) {
      return res.status(error.status).json({ status: error.message, code: error.code });
    }
    console.error("[mcp-feedback] oluşturma başarısız", error);
    res.status(500).json({ status: "Error", code: "FEEDBACK_CREATE_FAILED" });
  }
});

router.post(
  "/tickets",
  requireAuth,
  ticketCreateLimiter,
  reqBody(["department", "priority", "subject", "message"]),
  async (req, res) => {
    try {
      const ticket = await createTicket(req.user.id, req.body, { customerEmail: req.user.email });
      res.status(201).json({ status: "Ticket created", ticket });
    } catch (error) {
      if (error instanceof TicketError) {
        return res.status(400).json({ status: error.message, code: error.code });
      }
      console.error("[tickets] oluşturma başarısız", error);
      res.status(500).json({ status: "Error", code: "TICKET_CREATE_FAILED" });
    }
  },
);

router.get("/tickets/:id", requireAuth, async (req, res) => {
  try {
    const ticket = await findTicket(req.user.id, req.params.id);
    if (!ticket) return res.status(404).json({ status: "Ticket not found", code: "TICKET_NOT_FOUND" });
    // Yalnız gerçek müşteri oturumu "gördü" sayılır: yönetici hesabı ve PAT/MCP istemcileri sayılmaz.
    if (req.user.role !== "admin" && !req.pat) void markTicketSeen(req.user.id, req.params.id);
    res.json({ status: "ok", ticket });
  } catch (error) {
    console.error("[tickets] detay okunamadı", error);
    res.status(500).json({ status: "Error", code: "TICKET_UNAVAILABLE" });
  }
});

router.get("/tickets/:id/attachments/:attachmentId", requireAuth, async (req, res) => {
  try {
    const attachment = await findCustomerAttachment(req.user.id, req.params.id, req.params.attachmentId);
    if (!attachment) return res.status(404).json({ status: "Attachment not found", code: "ATTACHMENT_NOT_FOUND" });
    res.set("Cache-Control", "private, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.attachment(attachment.filename);
    res.type(attachment.mime_type);
    res.send(attachment.content);
  } catch (error) {
    console.error("[tickets] ek okunamadı", error);
    res.status(500).json({ status: "Error", code: "ATTACHMENT_UNAVAILABLE" });
  }
});

router.post(
  "/tickets/:id/messages/:messageId/attachments",
  requireAuth,
  ticketAttachmentLimiter,
  express.raw({ type: "application/octet-stream", limit: "5mb" }),
  async (req, res) => {
    try {
      let filename;
      try {
        filename = decodeURIComponent(req.get("X-Upload-Filename") || "");
      } catch {
        throw new TicketAttachmentError("ATTACHMENT_NAME_INVALID", "Dosya adı geçersiz");
      }
      const metadata = validateTicketAttachment({
        filename,
        buffer: req.body,
      });
      const scan = await scanTicketAttachment(req.body);
      const attachment = await addCustomerAttachment(
        req.user.id,
        req.params.id,
        req.params.messageId,
        { ...metadata, scanEngine: scan.engine, buffer: req.body },
      );
      res.status(201).json({ status: "Attachment uploaded", attachment });
    } catch (error) {
      if (error instanceof TicketAttachmentError) {
        return res.status(error.status).json({ status: error.message, code: error.code });
      }
      console.error("[tickets] ek yüklenemedi", error);
      res.status(500).json({ status: "Error", code: "ATTACHMENT_UPLOAD_FAILED" });
    }
  },
);

router.post(
  "/tickets/:id/replies",
  requireAuth,
  ticketReplyLimiter,
  reqBody(["message"]),
  async (req, res) => {
    try {
      const ticket = await addCustomerReply(req.user.id, req.params.id, req.body.message, {
        customerEmail: req.user.email,
      });
      res.status(201).json({ status: "Reply sent", ticket });
    } catch (error) {
      if (error instanceof TicketError) {
        return res.status(error.code === "TICKET_NOT_REPLYABLE" ? 409 : 400)
          .json({ status: error.message, code: error.code });
      }
      res.status(500).json({ status: "Error", error: error.message });
    }
  },
);

/**
 * Kullanıcının tüm dağıtımları.
 *
 * `?sync=1` verildiğinde kullanıcının tüm kayıtları önce Coolify'dan
 * tazelenir. Panel yoklaması böylece eski bir başarısız/durdurulmuş durum
 * göstermeden çalışan konteynerin gerçek durumunu sunar.
 */
router.get("/deployments", requireAuth, async (req, res) => {
  try {
    // Jeton yalnız kendi dağıtımlarını görür: paylaşılan (collaborator) satırlar, Coolify
    // senkronizasyonundan ÖNCE elenir.
    const ownOnly = Boolean(req.pat) && !patSeesSharedServices(req);
    const deployments =
      req.query.sync === "1"
        ? await syncDeployments(resourceUserId(req), { ownOnly })
        : await listDeployments(resourceUserId(req));
    const visible = ownOnly ? ownDeploymentsOnly(deployments, req.user.id) : deployments;

    res.json({ status: "ok", deployments: stripInternalDeploymentFields(visible) });
  } catch (error) {
    console.error("[deployments] liste yüklenemedi:", error);
    res.status(500).json({
      status: "Error listing deployments",
      code: "DEPLOYMENTS_LIST_FAILED",
    });
  }
});

/**
 * Oturum sahibinin kendi kaydı. Sorgu `WHERE id = ...` içermiyor: satırı
 * RLS politikası sınırlıyor (db/003_rls.sql). Jeton başkasının kimliğini
 * taşımadığı sürece buradan başka kimsenin verisi çıkamaz.
 */
// Ajan erişimi (PAT) yönetimi: yalnız oturum/JWT. Bayrak kapalıyken 404; PAT ile çağrı
// requireAuth içinde PAT_DISABLED / PAT_ROUTE_NOT_ALLOWED olur.
function agentTokensGate(req, res, next) {
  if (agentTokensEnabled()) return next();
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ") && isPatCandidate(header.slice(7))) return next();
  return res.status(404).json({ status: "Not found" });
}

// Yönetici hesap PAT alabilir; normal kipte MFA zorunludur. OAuth/onay çağrıları varsayılan korumayı kullanır.
async function adminWithoutMfa(userId, { internalPatMfaExempt = false } = {}) {
  const [{ auth_user_role: role }] = await sql`SELECT auth_user_role(${userId})`;
  if (String(role || "").toLowerCase() !== "admin") return false;
  return !(await mfa.getState(userId)).enabled && !(internalPatMfaExempt && internalMode());
}

router.get("/me/access-tokens", agentTokensGate, requireAuth, async (req, res) => {
  try {
    const rows = await listActiveTokens(req.user.id);
    const body = { tokens: rows.map(publicAccessToken) };
    if (await adminWithoutMfa(req.user.id, { internalPatMfaExempt: true })) body.mfaRequired = true;
    res.json(body);
  } catch (error) {
    console.error("[pat] liste alınamadı:", error.message);
    res.status(500).json({ status: "Error", code: "ACCESS_TOKENS_UNAVAILABLE" });
  }
});

// Oluşturma yeniden doğrulanmış bir eylemdir (parola/MFA, X-Account-Reauth); PAT zaten izin listesi dışındadır.
router.post("/me/access-tokens", agentTokensGate, requireAuth, async (req, res, next) => {
  try {
    if (await adminWithoutMfa(req.user.id, { internalPatMfaExempt: true })) {
      return res.status(403).json({ status: "Administrator accounts need MFA enabled to create access tokens", code: "ADMIN_MFA_REQUIRED" });
    }
    return next();
  } catch (error) {
    console.error("[pat] rol/MFA doğrulanamadı:", error.message);
    return res.status(503).json({ status: "Authorization unavailable", code: "AUTHORIZATION_UNAVAILABLE" });
  }
}, requireAccountReauth, async (req, res) => {
  const input = validateCreateInput(req.body);
  if (!input.ok) return res.status(400).json({ status: "Invalid access token request", code: input.code });
  try {
    const created = await createToken(req.user.id, input);
    if (created.code === "TOKEN_LIMIT") {
      return res.status(409).json({ status: "Active access token limit reached", code: "TOKEN_LIMIT" });
    }
    // Güvenlik bildirimi: hesap sahibi yeni anahtarı fark edebilsin (en iyi çaba; yanıtı geciktirmez).
    void sendAgentAccessGrantedMail({ to: req.user.email, kind: "pat", label: input.name }).catch((error) => {
      console.warn(`[mail] ajan erişimi bildirimi gönderilemedi: ${error.message}`);
    });
    res.set("Cache-Control", "no-store");
    res.status(201).json({ token: created.token, accessToken: publicAccessToken(created.row) });
  } catch (error) {
    console.error("[pat] oluşturulamadı:", error.message);
    res.status(500).json({ status: "Error", code: "ACCESS_TOKENS_UNAVAILABLE" });
  }
});

router.delete("/me/access-tokens/:id", agentTokensGate, requireAuth, async (req, res) => {
  if (!uuidParam.test(req.params.id)) return res.status(404).json({ status: "Not found" });
  try {
    if (!(await revokeToken(req.user.id, req.params.id))) return res.status(404).json({ status: "Not found" });
    res.status(204).end();
  } catch (error) {
    console.error("[pat] iptal edilemedi:", error.message);
    res.status(500).json({ status: "Error", code: "ACCESS_TOKENS_UNAVAILABLE" });
  }
});

router.use(createAgentOAuthSessionRouter({ requireAuth, requireAccountReauth, rateLimit, adminWithoutMfa }));
router.use(createApprovalsRouter({ requireAuth, requireAccountReauth, rateLimit, adminWithoutMfa }));

router.get("/me", requireAuth, async (req, res) => {
  try {
    const user = await getProfile(req.user.id);

    if (!user) {
      return res.status(404).json({ status: "User not found" });
    }

    res.json({
      status: "Profile retrieved successfully",
      user,
    });
  } catch (error) {
    res.status(500).json({ status: "Error retrieving profile", error: error.message });
  }
});

/** E-posta hariç hesap ve fatura profilini günceller. */
router.patch("/me", requireAuth, async (req, res, next) => {
  // TC kimlik/pasaport kaydı sıradan erişim anahtarıyla değiştirilemez.
  if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "socialSecurityNumber")) {
    return requireAccountReauth(req, res, next);
  }
  return next();
}, async (req, res) => {
  try {
    const user = await updateProfile(req.user.id, req.body ?? {});
    recordServerJourney(req.user.id, "profile");
    res.json({ status: "Profile updated", user });
  } catch (error) {
    if (error instanceof ProfileError) {
      return res.status(error.code === "PROFILE_NOT_FOUND" ? 404 : 400)
        .json({ status: error.message, code: error.code });
    }
    console.error("[profile] güncellenemedi:", error);
    res.status(500).json({ status: "Error updating profile" });
  }
});

/**
 * Faturalama döngüsünü günde bir kez çalıştırır.
 *
 * Harici bir zamanlayıcı (OS cron, k8s CronJob) yerine süreç içi
 * `setInterval` seçildi: tek bir uzun ömürlü Node süreci zaten çalışıyor,
 * ayrı bir zamanlama altyapısı kurmak bu ölçekte gereksiz karmaşıklık
 * olurdu. Açılışta bir kez de çalışıyor — sunucu planlanan saatte kapalıysa
 * o günün işi sessizce atlanmasın diye. Her tur kendi içinde idempotent
 * (bkz. billing-cron.js'teki NOT EXISTS / durum denetimleri), o yüzden
 * yeniden başlatmalarda tekrar çalışması zararsız.
 */
const BILLING_CRON_ENABLED = process.env.BILLING_CRON_ENABLED !== "false";
const BILLING_CRON_INTERVAL_MS = Number(process.env.BILLING_CRON_INTERVAL_MS || 60 * 1000);

function scheduleBillingCron() {
  if (!BILLING_CRON_ENABLED) {
    console.log("[billing] cron kapalı (BILLING_CRON_ENABLED=false)");
    return;
  }

  const run = () => {
    runBillingCycle().catch((error) => console.error(`[billing] döngü başarısız: ${error.message}`));
  };

  run();
  setInterval(run, BILLING_CRON_INTERVAL_MS);
}

/** Paddle işlem senkronu: açılışta ve 6 saatte bir (webhook kaçırırsa komisyon/net kazanç buradan tamamlanır). */
const PADDLE_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
function schedulePaddleTransactionSync() {
  const run = () => syncPaddleAll().then(({ transactions: t, adjustments: a }) => {
    if (t.skipped) return;
    console.log(`[paddle] işlem senkronu: ${t.fetched} işlem, ${t.linked} faturaya bağlı, ${t.unlinked} bağsız, ${t.failed} hata; ${a.fetched} iade, ${a.refunded} fatura kapandı, ${a.failed} hata`);
  }).catch((error) => console.warn(`[paddle] işlem senkronu başarısız: ${error?.code ?? error?.name}`));
  setTimeout(run, 30_000).unref();
  setInterval(run, PADDLE_SYNC_INTERVAL_MS).unref();
}

function scheduleJourneyPruning() {
  const run = () => Promise.all([pruneProductJourney(), pruneBehaviorEvents()]).catch((error) =>
    console.warn(`[journey] eski olaylar temizlenemedi: ${error.message}`));
  void run();
  setInterval(run, 24 * 60 * 60 * 1000).unref();
}

/** Süresi dolmuş dahili Veyra jetonlarını temizler (yalnız VEYRA_ENABLED iken; silme idempotenttir). */
const VEYRA_TOKEN_PURGE_INTERVAL_MS = 15 * 60 * 1000;
function scheduleVeyraInternalTokenPurge() {
  if (!veyraConfig.enabled) return;
  const run = () => assistantTokenStore.purgeInternal().catch((error) =>
    console.warn(`[veyra] süresi dolan dahili jetonlar temizlenemedi: ${error.code ?? error.name}`));
  void run();
  setInterval(run, VEYRA_TOKEN_PURGE_INTERVAL_MS).unref();
}

const DEPLOYMENT_MONITOR_ENABLED = process.env.DEPLOYMENT_MONITOR_ENABLED !== "false";
const deploymentMonitorInterval = Number(process.env.DEPLOYMENT_MONITOR_INTERVAL_MS || 30_000);
const DEPLOYMENT_MONITOR_INTERVAL_MS = Number.isFinite(deploymentMonitorInterval)
  ? Math.max(5_000, deploymentMonitorInterval)
  : 30_000;

function scheduleDeploymentMonitor() {
  if (!DEPLOYMENT_MONITOR_ENABLED) {
    console.log("[deploy] arka plan izleyicisi kapalı (DEPLOYMENT_MONITOR_ENABLED=false)");
    return;
  }
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "deployment-monitor", DEPLOYMENT_MONITOR_INTERVAL_MS, syncAllDeployments);
    } catch (error) {
      console.error(`[deploy] arka plan izleyicisi başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), DEPLOYMENT_MONITOR_INTERVAL_MS);
}

const DEPLOYMENT_RISK_SCAN_ENABLED = process.env.DEPLOYMENT_RISK_SCAN_ENABLED !== "false";
const deploymentRiskScanInterval = Number(process.env.DEPLOYMENT_RISK_SCAN_INTERVAL_MS || 6 * 60 * 60 * 1000);
const DEPLOYMENT_RISK_SCAN_INTERVAL_MS = Number.isFinite(deploymentRiskScanInterval)
  ? Math.max(60 * 60 * 1000, deploymentRiskScanInterval)
  : 6 * 60 * 60 * 1000;

// Askıdaki/engellenmiş hesapların kaynakları (uygulama, Compose, veritabanı) Coolify'da çalışıyorsa durdurulur.
const SUSPENDED_SWEEP_INTERVAL_MS = Math.max(2 * 60 * 1000, Number(process.env.SUSPENDED_RESOURCE_SWEEP_INTERVAL_MS) || 10 * 60 * 1000);
// Ücretli müşteri uyarılarının süresi dolanlar: depo yeniden taranır, eşleşme sürüyorsa yalnız dağıtım durdurulur.
const RISK_GRACE_TICK_MS = 15 * 60 * 1000;
function scheduleRiskGraceEnforcement() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "risk-grace-enforcement", RISK_GRACE_TICK_MS, async () => {
        const { enforceDueRiskWarnings } = await import("./lib/paid-risk-grace.js");
        const result = await enforceDueRiskWarnings();
        if (result.due) console.warn(`[risk-grace] due=${result.due} enforced=${result.enforced} fixed=${result.fixed} unavailable=${result.unavailable} failed=${result.failed}`);
      });
    } catch (error) {
      console.error(`[risk-grace] tur başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), RISK_GRACE_TICK_MS).unref();
}

function scheduleSuspendedResourceSweep() {
  if (process.env.SUSPENDED_RESOURCE_SWEEP_ENABLED === "false") return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "suspended-resource-sweep", SUSPENDED_SWEEP_INTERVAL_MS, async () => {
        const result = await sweepSuspendedAccountResources();
        if (result.running || result.failed.length || result.unavailable) {
          console.warn(`[suspension-sweep] checked=${result.checked} running=${result.running} stopped=${result.stopped} failed=${result.failed.length} unavailable=${result.unavailable}`);
        }
      });
    } catch (error) {
      console.error(`[suspension-sweep] tur başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), SUSPENDED_SWEEP_INTERVAL_MS).unref();
}

/**
 * Müşteri veritabanı yedek uzlaştırması (varsayılan saatlik, tek örnek kilitli): her PostgreSQL/MySQL/MongoDB için
 * günlük zamanlamanın var ve politikaya uygun olmasını sağlar; başarısız/gecikmiş yedek ve dış kopya sorunlarını yöneticiye
 * bildirir (aynı kod + hizmet için 24 saatte tek e-posta). Kapatmak: DB_BACKUP_AUTOMATION=false. docs/ops/DATABASE_BACKUPS.md.
 */
const DB_BACKUP_RECONCILE_INTERVAL_MS = Math.max(10 * 60_000, Number(process.env.DB_BACKUP_RECONCILE_INTERVAL_MS) || 60 * 60_000);
async function notifyDatabaseBackupProblem({ code, row, note }) {
  const serviceId = normalizeAlertServiceId(row?.service_id || "");
  if (!await shouldSendAdminAlert(redisClient, code, serviceId === "-" ? "" : serviceId)) return;
  await sendAdminOperationalErrorMail({
    code,
    customerEmail: row?.owner_email || "bilinmiyor",
    serviceId: serviceId === "-" ? "" : serviceId,
    poolState: "DB_BACKUP",
    poolError: String(note || "").slice(0, 280),
    action: `database ${String(row?.name || "").slice(0, 60)} ${String(row?.engine || "").slice(0, 12)}`,
  });
}
function scheduleDatabaseBackupReconcile() {
  if (process.env.DB_BACKUP_AUTOMATION === "false" || internalMode()) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "database-backup-reconcile", DB_BACKUP_RECONCILE_INTERVAL_MS, async () => {
        const result = await reconcileManagedDatabaseBackups({ alert: notifyDatabaseBackupProblem });
        if (result.created || result.updated || result.failed || result.problems.length) {
          console.warn(`[db-backup] checked=${result.checked} created=${result.created} updated=${result.updated} failed=${result.failed} problems=${result.problems.map((p) => p.code).join(",") || "-"}`);
        }
      });
    } catch (error) {
      console.warn(`[db-backup] uzlaştırma turu başarısız (${error?.name ?? "Error"}): ${String(error?.message ?? "").slice(0, 120)}`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void run(), 2 * 60_000).unref();
  setInterval(() => void run(), DB_BACKUP_RECONCILE_INTERVAL_MS).unref();
}

/** Günlük ayar anlık görüntüsü turu (PROJECT_BACKUPS_ENABLED); saatlik bakar, 20 saatten eski olanları alır. */
function scheduleProjectBackups() {
  if (process.env.PROJECT_BACKUPS_ENABLED !== "true" || internalMode()) return;
  const intervalMs = 60 * 60_000;
  const run = async () => {
    try {
      await runExclusiveTick(redisClient, "project-backup-snapshots", intervalMs, async () => {
        const result = await projectBackups.runScheduled({ targets: await projectBackupTargets() });
        if (result.created || result.failed) console.warn(`[project-backup] created=${result.created} failed=${result.failed}`);
      });
    } catch (error) {
      console.warn(`[project-backup] tur başarısız: ${String(error?.message ?? "").slice(0, 120)}`);
    }
  };
  setTimeout(() => void run(), 5 * 60_000).unref();
  setInterval(() => void run(), intervalMs).unref();
}

/** Hata takibi uzlaştırması: uygun olmayan projeleri askıya alır / yeniden etkinleştirir, 30 gün askıdakini ve başarısız silmeleri temizler. */
const ERROR_TRACKING_RECONCILE_INTERVAL_MS = 15 * 60_000;
function scheduleErrorTrackingReconcile() {
  if (!errorTracking.config.enabled) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "error-tracking-reconcile", ERROR_TRACKING_RECONCILE_INTERVAL_MS, async () => {
        const stats = await errorTracking.reconcile();
        if (stats && (stats.suspended || stats.resumed || stats.deleted || stats.failed)) {
          console.log(`[error-tracking] uzlaştırma suspended=${stats.suspended} resumed=${stats.resumed} deleted=${stats.deleted} failed=${stats.failed}`);
        }
      });
    } catch (error) {
      console.warn(`[error-tracking] uzlaştırma turu başarısız (${error?.name ?? "Error"})`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void run(), 60_000).unref();
  setInterval(() => void run(), ERROR_TRACKING_RECONCILE_INTERVAL_MS).unref();
}

/** Hata takibi uyarıları: her 2 dk yeni (imleçten sonra ilk görülen) sorunlar için sahibe e-posta; kendi tick kilidi, tek örnek. */
function scheduleErrorTrackingAlertPoll() {
  if (!errorTracking.config.enabled) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "error-tracking-alerts", ALERT_POLL_INTERVAL_MS, async () => {
        const stats = await notifyNewIssues({
          client: errorTracking.client, store: errorTracking.store, limiter: errorTrackingAlertLimiter, send: sendErrorTrackingAlertMail,
        });
        if (stats.mailed) console.log(`[error-tracking] uyarı yoklaması checked=${stats.checked} mailed=${stats.mailed} failed=${stats.failed}`);
      });
    } catch (error) {
      console.warn(`[error-tracking] uyarı yoklaması turu başarısız (${error?.name ?? "Error"})`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void run(), 90_000).unref();
  setInterval(() => void run(), ALERT_POLL_INTERVAL_MS).unref();
}

/** Destek talepleri için otomatik ilk yanıt (Claude Haiku). Kapatma anahtarı: SUPPORT_AUTO_REPLY_ENABLED. Tek örnek kilitli. */
function scheduleSupportAutoReply() {
  const config = loadSupportAutoReplyConfig();
  if (!config.enabled) {
    if (config.reason !== "FLAG_OFF") console.warn(`[support-auto-reply] kapalı: ${config.reason}`);
    return;
  }
  console.log(`[support-auto-reply] etkin model=${config.model} since=${config.since.toISOString()} aralık=${config.intervalMs}ms`);
  const worker = createSupportAutoReply({
    sql, config, callModel: callTriageModel, sendReplyMail: sendTicketReplyMail, sendEscalationMail: sendAdminTicketEscalationMail,
  });
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "support-auto-reply", config.intervalMs, async () => {
        const stats = await worker.runOnce();
        if (stats.claimed) console.log(`[support-auto-reply] claimed=${stats.claimed} handled=${stats.handled}`);
      });
    } catch (error) {
      console.warn(`[support-auto-reply] tur başarısız (${error?.name ?? "Error"})`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void run(), 15_000).unref();
  setInterval(() => void run(), config.intervalMs).unref();
}

/** Örnek Workspace: süresi dolan geçici hesapların çalışan uygulamalarını durdurur (veri silinmez). 10 dk, tek örnek kilitli. */
const INTERNAL_ACCOUNT_EXPIRY_INTERVAL_MS = Number(process.env.INTERNAL_ACCOUNT_EXPIRY_INTERVAL_MS || 10 * 60_000);
function scheduleInternalAccountExpiry() {
  if (!internalMode()) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "internal-account-expiry", INTERNAL_ACCOUNT_EXPIRY_INTERVAL_MS, async () => {
        const result = await stopExpiredInternalAccounts({
          sql,
          revokeAccess: async (userId) => {
            await internalAccountGate.invalidate(userId);
            await Promise.all([revokeAllSessions(userId), revokeAllAccessTokensForUser(userId), revokeAllAgentCredentials(userId)]);
          },
          // Yalnız ACTIVE değil, hesabın TÜM hizmetleri: askıdaki/iptal hizmette çalışan veritabanı da durdurulur.
          listServices: (userId) => withUser(userId, (tx) => tx`SELECT id FROM services WHERE user_id = ${userId}`),
          stopDeployments: stopAllForService,
          stopDatabases: stopAllManagedDatabasesForService,
          stopAccountDeployments: stopAllForAccount,
          audit: (adminId, action, targetId, detail) => sql`SELECT admin_log(${adminId}::uuid, ${action}, ${"user"}, ${targetId}, ${JSON.stringify(detail)}::text::jsonb, ${null})`,
        });
        if (result.checked) console.info(`[internal-accounts] süre dolum: kontrol=${result.checked} durdurulan=${result.stopped} hata=${result.failed}`);
      });
    } catch (error) {
      console.error(`[internal-accounts] süre dolum turu başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), INTERNAL_ACCOUNT_EXPIRY_INTERVAL_MS).unref();
}

function scheduleDeploymentRiskMonitor() {
  if (!DEPLOYMENT_RISK_SCAN_ENABLED) {
    console.log("[deployment-risk] periyodik tarama kapalı (DEPLOYMENT_RISK_SCAN_ENABLED=false)");
    return;
  }
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "deployment-risk-monitor", DEPLOYMENT_RISK_SCAN_INTERVAL_MS, async () => {
        const result = await scanLiveDeploymentRisks();
        console.info(`[deployment-risk] owners=${result.owners} checked=${result.checked} findings=${result.findings} unavailable=${result.unavailable}`);
      });
    } catch (error) {
      console.error(`[deployment-risk] periyodik tarama başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), DEPLOYMENT_RISK_SCAN_INTERVAL_MS).unref();
}

const RESOURCE_RECONCILE_INTERVAL_MS = Math.max(
  60 * 60 * 1000,
  Number(process.env.RESOURCE_RECONCILE_INTERVAL_MS || 6 * 60 * 60 * 1000),
);

function scheduleDeploymentResourceReconciler() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runExclusiveTick(redisClient, "resource-reconciler", RESOURCE_RECONCILE_INTERVAL_MS, reconcileAllDeploymentResources);
    } catch (error) {
      console.error(`[deploy] kaynak uzlaştırması başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), RESOURCE_RECONCILE_INTERVAL_MS);
}

const AUTO_DEPLOY_RECOVERY_ENABLED = process.env.AUTO_DEPLOY_RECOVERY_ENABLED !== "false";
const boundedInterval = (value, fallback, minimum) => {
  const parsed = Number(value || fallback);
  return Number.isFinite(parsed) ? Math.max(minimum, parsed) : fallback;
};
const AUTO_DEPLOY_RECOVERY_INTERVAL_MS = boundedInterval(
  process.env.AUTO_DEPLOY_RECOVERY_INTERVAL_MS,
  300_000,
  30_000,
);
const INFRASTRUCTURE_RECOVERY_INTERVAL_MS = boundedInterval(
  process.env.INFRASTRUCTURE_RECOVERY_INTERVAL_MS,
  5 * 60_000,
  60_000,
);

async function recoverInfrastructurePushes() {
  for (const target of configuredInfrastructureTargets()) {
    // Yol filtreli yan uygulamalar yalnız ilgili push ile deploy edilir;
    // her ana dal commit'inde yeniden derlenmesinler.
    if (target.paths.length > 0) continue;
    try {
      const ownerLogin = target.fullName.split("/", 1)[0];
      const [identity] = await sql`
        SELECT github_infrastructure_recovery_user(${ownerLogin}) AS user_id
      `;
      if (!identity?.user_id) {
        console.warn(`[github-recovery] ${target.fullName} için bağlı GitHub hesabı bulunamadı`);
        continue;
      }
      const head = await github.branchHeadCommit(
        identity.user_id,
        `https://github.com/${target.fullName}`,
        target.branch,
      );
      if (!/^[0-9a-f]{40}$/i.test(head.sha)) continue;
      const history = await listApplicationDeployments(target.uuid);
      if (deploymentHistoryContainsCommit(history, head.sha)) continue;

      const key = `github:infra-reconcile:${target.uuid}:${head.sha}`;
      const accepted = await redisClient.set(key, "processing", { NX: true, EX: 900 });
      if (accepted !== "OK") continue;
      try {
        const queued = await triggerCoolifyDeploy(target.uuid, { source: "PUSH", branch: target.branch });
        if (queued.ignored) { await redisClient.del(key); continue; }
        await redisClient.set(key, "queued", { EX: 86_400 });
        console.info(`[github-recovery] ${target.fullName}@${head.shortSha} altyapı kuyruğuna alındı`);
      } catch (error) {
        await redisClient.del(key).catch(() => {});
        throw error;
      }
    } catch (error) {
      console.warn(`[github-recovery] ${target.fullName} kontrol edilemedi: ${error.message}`);
    }
  }
}

function scheduleAutoDeployRecovery() {
  void (async () => {
    const nativeResult = await disableNativeManagedAutoDeploy();
    console.info(
      `[deploy-authz] native auto deploy: ${nativeResult.disabled}/${nativeResult.checked} kapatıldı, ` +
      `${nativeResult.failed} hata`,
    );
    const legacyResult = await reauthorizeLegacyGitHubDeployments();
    console.info(
      `[deploy-authz] eski GitHub kayıtları: ${legacyResult.enabled}/${legacyResult.checked} açıldı, ` +
      `${legacyResult.skipped} atlandı, ${legacyResult.denied} yetkisiz, ${legacyResult.failed} hata; ` +
      `${legacyResult.verifiedEnabled} etkin ve doğrulanabilir kayıt`,
    );
  })().catch((error) => {
    console.error(`[deploy-authz] repo yetki uzlaştırması başarısız: ${error.message}`);
  });

  if (!AUTO_DEPLOY_RECOVERY_ENABLED) {
    console.log("[github-recovery] otomatik telafi kapalı");
    return;
  }
  let customerRunning = false;
  const recoverCustomers = async () => {
    if (customerRunning) return;
    customerRunning = true;
    try {
      await runExclusiveTick(redisClient, "github-push-recovery", AUTO_DEPLOY_RECOVERY_INTERVAL_MS, () => recoverMissedGitHubPushes());
    } catch (error) {
      console.error(`[github-recovery] müşteri turu başarısız: ${error.message}`);
    } finally {
      customerRunning = false;
    }
  };

  let infrastructureRunning = false;
  const recoverInfrastructure = async () => {
    if (infrastructureRunning) return;
    infrastructureRunning = true;
    try {
      await recoverInfrastructurePushes();
    } finally {
      infrastructureRunning = false;
    }
  };

  void recoverCustomers();
  void recoverInfrastructure();
  setInterval(() => void recoverCustomers(), AUTO_DEPLOY_RECOVERY_INTERVAL_MS);
  setInterval(() => void recoverInfrastructure(), INFRASTRUCTURE_RECOVERY_INTERVAL_MS);
}

router.get("/referrals", requireAuth, async (req, res) => {
  try {
    const [row] = await withUser(req.user.id, (tx) => tx`SELECT get_referral_summary(${req.user.id}) AS summary`);
    const summary = row?.summary || {};
    const origin = String(process.env.FRONTEND_URL || "https://deployvera.com").replace(/\/+$/, "");
    return res.json({
      ...summary,
      inviteUrl: summary.referralCode ? `${origin}/register?ref=${encodeURIComponent(summary.referralCode)}` : null,
    });
  } catch (error) {
    return res.status(500).json({ status: "Failed to load referrals", code: "REFERRAL_LOAD_FAILED", error: error.message });
  }
});

router.get("/feedback", requireAuth, async (req, res) => {
  try {
    const [row] = await withUser(req.user.id, (tx) => tx`SELECT get_user_review_status(${req.user.id}) AS feedback`);
    return res.json(row?.feedback || { eligible: false, review: null });
  } catch (error) {
    return res.status(500).json({ status: "Failed to load feedback status", code: "FEEDBACK_LOAD_FAILED", error: error.message });
  }
});

router.post("/feedback", requireAuth, reqBody(["rating"]), async (req, res) => {
  const rating = Number(req.body.rating);
  const comment = String(req.body.comment || "").trim();
  const deploymentId = req.body.deploymentId ? String(req.body.deploymentId).trim() : null;
  const allowPublic = req.body.allowPublic === true;
  // A rating alone is enough; the comment is optional (db/247).
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length > 1500) {
    return res.status(400).json({ status: "Valid rating (1-5) required; comment is optional", code: "INVALID_REVIEW" });
  }
  try {
    const [saved] = await withUser(req.user.id, (tx) => tx`
      SELECT * FROM submit_deployment_review(${req.user.id}, ${deploymentId}::uuid, ${rating}, ${comment}, ${allowPublic})
    `);
    void sendAdminReviewSubmittedMail({
      userEmail: saved.user_email,
      userName: saved.user_name,
      deploymentName: saved.deployment_name,
      rating: saved.rating,
      comment: saved.comment,
    }).catch((err) => console.warn(`[feedback] admin mail failed: ${err.message}`));
    return res.status(201).json({
      review: {
        id: saved.review_id,
        rating: saved.rating,
        comment: saved.comment,
        allowPublic: saved.allow_public,
      },
    });
  } catch (error) {
    return res.status(500).json({ status: "Failed to submit feedback", code: "FEEDBACK_SAVE_FAILED", error: error.message });
  }
});

router.post("/feedback/dismiss", requireAuth, async (req, res) => {
  try {
    await withUser(req.user.id, (tx) => tx`SELECT dismiss_deployment_review_prompt(${req.user.id})`);
    return res.json({ dismissed: true });
  } catch (error) {
    return res.status(500).json({ status: "Failed to dismiss feedback", code: "FEEDBACK_DISMISS_FAILED", error: error.message });
  }
});

// Harman -> eski görünüm geçişi: isteğe bağlı neden/not (db/249). Panel gönderim hatasını yutar; geçiş engellenmez.
const uiFeedbackLimiter = rateLimit({ name: "ui-feedback", max: 10, windowSeconds: 3600, keyFrom: (req) => req.user.id });
router.post("/ui-feedback", requireAuth, uiFeedbackLimiter, async (req, res) => {
  const feedback = parseUiFeedback(req.body);
  if (!feedback) return res.status(400).json({ status: "Invalid feedback", code: "INVALID_UI_FEEDBACK" });
  try {
    await withUser(req.user.id, (tx) => tx`
      INSERT INTO ui_feedback (user_id, kind, reasons, note)
      VALUES (${req.user.id}, ${feedback.kind}, ${sql.array(feedback.reasons)}::text[], ${feedback.note})
    `);
    return res.sendStatus(204);
  } catch (error) {
    console.error("[ui-feedback] kaydedilemedi:", error.message);
    return res.status(500).json({ status: "Failed to save feedback", code: "UI_FEEDBACK_SAVE_FAILED" });
  }
});

// Yönetim uçları ayrı dosyada: kaynağı açık sürümde bu dosya yoktur, o yüzden yalnız varsa yüklenir.
// Kayıt en sonda: /admin yollarını yakalayan başka rota yok, sıra davranışı değiştirmez.
if (existsSync(new URL("./admin/routes.js", import.meta.url))) {
  const { registerAdminRoutes } = await import("./admin/routes.js");
  registerAdminRoutes({
    adminReportCache,
    adminReportWarmup,
    assistantTokenStore,
    bridgeItemOwners,
    deployErrorResponse,
    domainErrorResponse,
    internalModeOnly,
    errorTracking,
    internalAccountGate,
    managedDatabaseErrorResponse,
    normalizeRequestedScope,
    router,
    sendResourceMonitorFailure,
    tarpitUser,
    uuidParam,
    veyraConfig,
  });
}

// GlitchTip: tüm rotalardan sonra, aşağıdaki hata ara katmanından önce (DSN yoksa no-op).
attachExpressErrorHandler(app);
app.use((error, _req, res, next) => {
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ status: "Dosya 5 MB sınırını aşıyor", code: "ATTACHMENT_TOO_LARGE" });
  }
  return next(error);
});

// Tüm arayüzlerde dinliyoruz ki panele başka bir cihazdan (Tailscale, yerel
// ağ) bakılabilsin. Dışarı açılma kararı ağ katmanının işi, uygulamanın değil.
const httpServer = app.listen(port, "0.0.0.0", () => {
  console.log(`Server is running on port ${port}`);
  // Açılışta bir kez sınanıyor; başarısızlık sunucuyu düşürmüyor ama
  // üretimde kaydın çalışmayacağı yüksek sesle söyleniyor.
  void verifyConnection();
  // Uygulama rolü RLS'e tabi olmalı; değilse kritik günlük + yönetici uyarısı (başlatma engellenmez).
  void checkDbRoleSubjectToRls({
    query: () => sql`SELECT (rolsuper OR rolbypassrls) AS bypasses_rls, rolname AS role FROM pg_roles WHERE rolname = current_user`,
    log: (message) => console.error(message),
    alert: () => sendAdminOperationalErrorMail({
      code: "DB_ROLE_BYPASSES_RLS", customerEmail: "platform", serviceId: "", poolState: "CRITICAL",
      poolError: "Uygulama veritabani rolu superuser veya BYPASSRLS; RLS izolasyonu uygulanmiyor.", action: "startup",
    }),
  });
  scheduleBillingCron();
  schedulePaddleTransactionSync();
  scheduleJourneyPruning();
  scheduleAdminReportWarmup();
  scheduleCriticalSecurityMail();
  scheduleOnboardingNudges();
  scheduleFreemiumUpsells();
  scheduleTrialEndValueMails();
  scheduleEmailOutboxRetry();
  scheduleLogArchivePurge();
  scheduleWeeklyDigests();
  userIpAudit.scheduleUserIpHistoryPrune();
  scheduleVeyraInternalTokenPurge();
  adminPush.scheduleAdminPush();
  scheduleDeploymentMonitor();
  scheduleDeploymentRiskMonitor();
  scheduleSuspendedResourceSweep();
  scheduleProjectBackups();
  zipUploads.startSweeper();
  scheduleDatabaseBackupReconcile();
  scheduleInternalAccountExpiry();
  scheduleErrorTrackingReconcile();
  scheduleErrorTrackingAlertPoll();
  scheduleSupportAutoReply();
  scheduleAccessPoller({
    enabled: internalMode(),
    store: sqlAccessStore(sql),
    runExclusive: (intervalMs, work) => runExclusiveTick(redisClient, "access-poll", intervalMs, work),
  });
  // Askıdaki hesaplar: 23. gün uyarı, 30. gün veri silme (fatura hariç; hesap askıda kalır). db/193.
  scheduleSuspendedAccountPurge({ runExclusive: (task) => runExclusiveTick(redisClient, "suspended-account-purge", 6 * 60 * 60_000, task) });
  scheduleRiskGraceEnforcement();
  scheduleDeploymentResourceReconciler();
  scheduleAutoDeployRecovery();
});
// Tailnet dinleyicisi yalnız TAILNET_LOGIN_ENABLED=true ve ayarlar geçerliyse açılır.
// Genel Traefik yönlendiricileri bu porta gitmez; önünde sunucudaki özel vekil durur.
const tailnetServer = tailnetConfig.enabled ? http.createServer(tailnetRequestListener(app)) : null;
tailnetServer?.listen(tailnetConfig.port, "0.0.0.0", () => {
  console.log(`[tailnet] özel giriş dinleyicisi ${tailnetConfig.port} portunda (${tailnetConfig.logins.size} kimlik)`);
});
installGracefulShutdown(httpServer, {
  exit: (code) => { void flushGlitchtip(2000).finally(() => process.exit(code)); },
  onShutdown: () => tailnetServer?.close(),
});

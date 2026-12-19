const actionRulesSource = [
  [/^\/deployments\/[^/]+\/workspace$/, "WORKSPACE_ACCESS"],
  [/^\/admin(?:\/|$)/, "ADMIN_ACCESS_DENIED"],
  [/^\/sessions\/[^/]+$/, "SESSION_REVOKE"],
  [/^\/mfa\/setup$/, "MFA_SETUP"],
  [/^\/mfa\/enable$/, "MFA_ENABLE"],
  [/^\/mfa\/disable$/, "MFA_DISABLE"],
  [/^\/change-password$/, "PASSWORD_CHANGE"],
  [/^\/services\/trial$/, "TRIAL_CREATE"],
  [/^\/services$/, "SERVICE_CREATE"],
  [/^\/services\/[^/]+\/cancel$/, "SERVICE_CANCEL"],
  [/^\/services\/[^/]+$/, "SERVICE_DELETE"],
  [/^\/invoices\/[^/]+\/pay$/, "PAYMENT_START"],
  [/^\/github\/connect$/, "GITHUB_CONNECT"],
  [/^\/github$/, "GITHUB_DISCONNECT"],
  [/^\/gitlab\/connect$/, "GITLAB_CONNECT"],
  [/^\/gitlab$/, "GITLAB_DISCONNECT"],
  [/^\/services\/[^/]+\/deployments$/, "DEPLOYMENT_CREATE"],
  [/^\/deployments\/[^/]+\/deploy$/, "DEPLOYMENT_DEPLOY"],
  [/^\/deployments\/[^/]+\/auto-deploy$/, "AUTO_DEPLOY_UPDATE"],
  [/^\/deployments\/[^/]+\/domain\/verification$/, "DOMAIN_VERIFY"],
  [/^\/deployments\/[^/]+\/domain$/, "DOMAIN_UPDATE"],
  [/^\/deployments\/[^/]+\/(start|stop|restart)$/, "DEPLOYMENT_CONTROL"],
  [/^\/deployments\/[^/]+\/sync$/, "DEPLOYMENT_SYNC"],
  [/^\/deployments\/[^/]+\/repository-commits\/[^/]+\/deploy$/, "COMMIT_DEPLOY"],
  [/^\/deployments\/[^/]+\/builds\/[^/]+\/rollback$/, "DEPLOYMENT_ROLLBACK"],
  [/^\/deployments\/[^/]+\/envs(\/bulk)?$/, "ENV_UPDATE"],
  [/^\/deployments\/[^/]+\/envs\/[^/]+$/, "ENV_DELETE"],
  [/^\/deployments\/[^/]+\/backups\/(?:config\/[^/]+|volumes)\/restore$/, "PROJECT_RESTORE"],
  [/^\/deployments\/[^/]+\/backups$/, "PROJECT_BACKUP"],
  [/^\/deployments\/[^/]+\/service$/, "DEPLOYMENT_MOVE"],
  [/^\/deployments\/[^/]+$/, "DEPLOYMENT_UPDATE"],
  // Geri yükleme veriyi ezer: denetim akışında genel güncellemeden ayrı görünsün.
  [/^\/managed-databases\/[^/]+\/(?:backups\/[^/]+\/)?restore$/, "DATABASE_RESTORE"],
  [/^\/managed-databases(?:\/|$)/, "DATABASE_UPDATE"],
  [/^\/database-connections\/[^/]+\/session$/, "DATABASE_SESSION"],
  [/^\/tickets$/, "TICKET_CREATE"],
  [/^\/tickets\/[^/]+\/messages$/, "TICKET_REPLY"],
  [/^\/me\/access-tokens$/, "ACCESS_TOKEN_CREATE"],
  [/^\/me\/access-tokens\/[^/]+$/, "ACCESS_TOKEN_REVOKE"],
  [/^\/assistant-tokens$/, "ASSISTANT_TOKEN_CREATE"],
  [/^\/assistant-tokens\/[^/]+$/, "ASSISTANT_TOKEN_REVOKE"],
  [/^\/my\/host-services\/action$/, "HOST_SERVICE_ACTION"],
  [/^\/me$/, "PROFILE_UPDATE"],
];

const actionRules = actionRulesSource.map(([pattern, action]) => [new RegExp(pattern.source, "i"), action]);

export function requestPath(req) {
  return String(req.originalUrl || req.url || "/unknown")
    .split("?", 1)[0]
    .replace(/^\/api(?=\/)/i, "")
    // Yol büyük/küçük harf ve tekrarlı eğik çizgi varyantlarından bağımsız sınıflandırılır.
    .replace(/\/{2,}/g, "/")
    .replace(/^\/[^/]*/, (segment) => segment.toLowerCase()) || "/";
}

export function activityAction(path) {
  return actionRules.find(([pattern]) => pattern.test(path))?.[1] ?? "USER_MUTATION";
}

export function activityTarget(req, path = requestPath(req)) {
  if (req.activityTarget?.type) return { type: String(req.activityTarget.type), id: req.activityTarget.id ?? null };
  const firstId = path.split("/").filter(Boolean)[1] ?? null;
  const id = req.params?.id ?? req.params?.deploymentId ?? req.params?.serviceId ?? firstId;
  if (path.startsWith("/deployments/")) return { type: "deployment", id };
  if (path.startsWith("/services/")) return { type: "service", id };
  if (path.startsWith("/invoices/")) return { type: "invoice", id };
  if (path.startsWith("/tickets/")) return { type: "ticket", id };
  if (path.startsWith("/managed-databases/")) return { type: "database", id };
  if (path.startsWith("/sessions/")) return { type: "session", id };
  if (path.startsWith("/assistant-tokens")) return { type: "assistant_token", id };
  return { type: null, id: null };
}

export function activityRoute(req, path = requestPath(req)) {
  const route = typeof req.route?.path === "string" ? req.route.path : null;
  return route || path.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ":id");
}

import { Router } from "express";
import { normalizeRoutePattern } from "./personal-access-tokens.js";
import { panelBase } from "./agent-oauth.js";
import { normalizeCustomDomain } from "./custom-domains.js";
import {
  approvalFingerprint, approvalKindFor, describeAction, envKeysFromBody, envWriteOverwrites, isEnvWriteRoute, resolveEnvKey, effectiveStatus, isApprovalId, publicApproval,
} from "./agent-approvals.js";
import {
  consumeApproval, createApproval, decideApproval, findDeploymentTarget, findProjectName, findServiceLabel, getApproval, listApprovals,
} from "./agent-approvals-store.js";

// Onay sayfasında gösterilen alan adı: doğrulama ön katmanı zaten geçerli olduğunu denetledi; kanonik biçime çevrilir.
function normalizeDomainForDisplay(value) {
  try { return normalizeCustomDomain(value); } catch { return ""; }
}

const denyBody = (code) => ({
  status: code === "APPROVAL_PENDING" ? "Approval is still pending" : "Approval is not valid for this request",
  code,
});

/**
 * Riskli rotalarda (rollback, ortam değişkeni silme; isteğe bağlı dağıtım) jeton isteklerine
 * kullanıcı onayı şart koşar. Sınırlayıcılardan SONRA, işleyiciden hemen önce yerleştirilir
 * (reddedilen istek onayı yakmasın). Oturum/JWT istekleri etkilenmez.
 */
export async function requireApproval(req, res, next) {
  if (!req.pat) return next();
  const pattern = normalizeRoutePattern(req.baseUrl, req.route?.path);
  let envOverwrite = false;
  if (isEnvWriteRoute({ method: req.method, pattern })) {
    try {
      const { listEnv } = await import("./deployments.js");
      const envs = await listEnv(req.user.id, req.params.id);
      envOverwrite = envWriteOverwrites(req.body, Array.isArray(envs) ? envs.map((e) => e?.key) : null);
    } catch {
      envOverwrite = true; // mevcut anahtarlar okunamadı: güvenli taraf
    }
  }
  const kind = approvalKindFor({ method: req.method, pattern, requireDeployApproval: req.pat.requireDeployApproval, envOverwrite });
  if (!kind) return next();
  const fingerprint = approvalFingerprint({ method: req.method, pattern, params: req.params, body: req.body });
  const supplied = req.get("X-DeployVera-Approval");
  try {
    if (supplied !== undefined) {
      if (!isApprovalId(supplied)) return res.status(403).json(denyBody("APPROVAL_INVALID"));
      const verdict = await consumeApproval({ userId: req.user.id, tokenId: req.pat.id, id: supplied, fingerprint });
      return verdict.ok ? next() : res.status(403).json(denyBody(verdict.code));
    }
    let projectName;
    const extra = {};
    if (kind === "create_project") {
      // :id burada hizmet kimliğidir; onay sayfası hizmet adını, depoyu ve dalı gösterir.
      projectName = await findServiceLabel(req.user.id, req.params.id);
      Object.assign(extra, { repoUrl: req.body?.repoUrl, branch: req.body?.branch ?? "main", appName: req.body?.name });
    } else if (kind === "set_domain" || kind === "remove_domain") {
      const target = await findDeploymentTarget(req.user.id, req.params.id);
      projectName = target ? target.name : null;
      extra.domain = kind === "set_domain" ? req.body?.domain : target?.customDomain;
      if (kind === "set_domain" && typeof req.body?.domain === "string") extra.domain = normalizeDomainForDisplay(req.body.domain);
    } else {
      projectName = await findProjectName(req.user.id, req.params.id);
      if (kind === "delete_env") extra.envKey = await resolveEnvKey(req.user.id, req.params.id, req.params.envUuid);
      if (kind === "set_env" || kind === "set_env_bulk") extra.envKeys = envKeysFromBody(req.body);
    }
    if (projectName === null) return res.status(404).json({ status: "Not found" });
    // Bağlı alan adı yokken kaldırma için onay istenmez.
    if (kind === "remove_domain" && !extra.domain) {
      return res.status(409).json({ status: "No custom domain is connected", code: "CUSTOM_DOMAIN_NOT_CONNECTED" });
    }
    const action = describeAction(kind, req.params, projectName, extra);
    const created = await createApproval({
      userId: req.user.id,
      token: { id: req.pat.id, kind: req.pat.kind || "pat", label: req.pat.label },
      fingerprint, action,
    });
    if (created.code) {
      return res.status(429).json({ status: "Too many pending approvals", code: "APPROVAL_LIMIT" });
    }
    if (created.created) {
      // Bildirim: kullanıcıya e-posta/push için 5 dilde şablon gerekir; şimdilik yalnız günlük (sır içermez).
      console.log(`[approval] onay bekliyor (${created.row.id}, ${kind}, ${req.pat.kind || "pat"}:${req.pat.id})`);
    }
    res.set("Cache-Control", "no-store");
    return res.status(403).json({
      status: "Approval required for this action",
      code: "APPROVAL_REQUIRED",
      approvalId: created.row.id,
      approvalUrl: `${panelBase()}/approve/${created.row.id}`,
      expiresAt: created.row.expires_at,
      action: created.row.action,
    });
  } catch (error) {
    console.error("[approval] doğrulanamadı:", error.message);
    return res.status(503).json({ status: "Authorization unavailable", code: "AUTHORIZATION_UNAVAILABLE" });
  }
}

/** Onay uçları (oturum). /status ayrıca onayı isteyen jeton tarafından okunabilir. */
export function createApprovalsRouter({ requireAuth, requireAccountReauth, rateLimit, adminWithoutMfa }) {
  const r = Router();
  const limiter = rateLimit({ name: "approvals", max: 120, windowSeconds: 60, keyFrom: (req) => req.user.id });
  const fail = (res, error) => {
    console.error("[approval] hata:", error.message);
    return res.status(500).json({ status: "Error", code: "APPROVALS_UNAVAILABLE" });
  };

  r.get("/me/approvals", requireAuth, limiter, async (req, res) => {
    try {
      const rows = await listApprovals(req.user.id, { pendingOnly: req.query.status !== "all" });
      res.json({ approvals: rows.map(publicApproval) });
    } catch (error) { fail(res, error); }
  });

  r.get("/approvals/:id/status", requireAuth, limiter, async (req, res) => {
    if (!isApprovalId(req.params.id)) return res.status(404).json({ status: "Not found" });
    try {
      const row = await getApproval(req.user.id, req.params.id);
      if (!row || (req.pat && row.token_id !== req.pat.id)) return res.status(404).json({ status: "Not found" });
      res.json({ status: effectiveStatus(row) });
    } catch (error) { fail(res, error); }
  });

  r.get("/approvals/:id", requireAuth, limiter, async (req, res) => {
    if (!isApprovalId(req.params.id)) return res.status(404).json({ status: "Not found" });
    try {
      const row = await getApproval(req.user.id, req.params.id);
      if (!row) return res.status(404).json({ status: "Not found" });
      res.json({ approval: publicApproval(row) });
    } catch (error) { fail(res, error); }
  });

  async function decide(req, res, status) {
    if (!isApprovalId(req.params.id)) return res.status(404).json({ status: "Not found" });
    try {
      const row = await decideApproval(req.user.id, req.params.id, status);
      if (row) return res.json({ approval: publicApproval(row) });
      const existing = await getApproval(req.user.id, req.params.id);
      if (!existing) return res.status(404).json({ status: "Not found" });
      const code = effectiveStatus(existing) === "expired" ? "APPROVAL_EXPIRED" : "APPROVAL_NOT_PENDING";
      return res.status(code === "APPROVAL_EXPIRED" ? 410 : 409).json({ status: "Approval cannot be decided", code });
    } catch (error) { return fail(res, error); }
  }

  r.post("/approvals/:id/approve", requireAuth, async (req, res, next) => {
    try {
      if (await adminWithoutMfa(req.user.id)) {
        return res.status(403).json({ status: "Administrator accounts need MFA enabled to approve agent actions", code: "ADMIN_MFA_REQUIRED" });
      }
      return next();
    } catch (error) {
      console.error("[approval] rol/MFA doğrulanamadı:", error.message);
      return res.status(503).json({ status: "Authorization unavailable", code: "AUTHORIZATION_UNAVAILABLE" });
    }
  }, limiter, requireAccountReauth, (req, res) => decide(req, res, "approved"));

  r.post("/approvals/:id/deny", requireAuth, limiter, (req, res) => decide(req, res, "denied"));

  return r;
}

import { validateTokenCreateBody, validateTokenDomainBody } from "./agent-project-tools.js";
import { stripInternalDeploymentFields } from "./customer-deployment-view.js";

/**
 * Jeton (PAT/OAuth) isteklerinde proje oluşturma ve alan adı rotalarının ÖN KATMANLARI. Onay
 * (requireApproval) öncesinde çalışır: geçersiz ya da kesinlikle başarısız olacak bir istek için
 * kullanıcıdan onay istenmez ve onay yakılmaz. Oturum/JWT istekleri etkilenmez (panel akışı aynı).
 * Kesin kararlar (kota, kaynak erişimi, kaynak sahipliği) yine createDeployment/setCustomDomain içindedir.
 */
export function createAgentProjectGuards({ findService, countDeployments, setCustomDomain, deployErrorResponse, resourceUserId }) {
  const reject = (res, status, code, extra = {}) => res.status(status).json({
    status: extra.field ? `Invalid or not allowed field: ${extra.field}` : status === 409 ? "No free capacity in this service" : "Request rejected",
    code, ...extra,
  });

  async function tokenCreateGuard(req, res, next) {
    if (!req.pat) return next();
    const check = validateTokenCreateBody(req.body);
    if (!check.ok) return reject(res, check.code === "PAT_FIELD_NOT_ALLOWED" ? 403 : 400, check.code, { field: check.field });
    try {
      const service = await findService(req.user.id, req.params.id);
      if (!service || service.user_id !== req.user.id) return reject(res, 404, "SERVICE_NOT_FOUND");
      if (service.plan_kind !== "CONTAINER") return reject(res, 400, "PLAN_NOT_DEPLOYABLE");
      if (service.status !== "ACTIVE" || service.payment_overdue) return reject(res, 400, "SERVICE_INACTIVE");
      const used = await countDeployments(req.user.id, service.id);
      if (used >= Number(service.app_quota)) {
        return reject(res, 409, "QUOTA_EXCEEDED", { quota: Number(service.app_quota), used });
      }
      return next();
    } catch (error) {
      return deployErrorResponse(res, error);
    }
  }

  async function tokenDomainGuard(req, res, next) {
    if (!req.pat) return next();
    const check = validateTokenDomainBody(req.body);
    if (!check.ok) return reject(res, check.code === "PAT_FIELD_NOT_ALLOWED" ? 403 : 400, check.code, { field: check.field });
    try {
      const result = await setCustomDomain(resourceUserId(req), req.params.id, check.domain, { includeWww: check.includeWww, dryRun: true });
      // Aynı alan adı zaten bağlı: onay gereksiz, işlem zaten tamam.
      if (result?.alreadyAttached) {
        return res.json({ status: "Custom domain updated", deployment: stripInternalDeploymentFields(result.deployment) });
      }
      return next();
    } catch (error) {
      return deployErrorResponse(res, error);
    }
  }

  /** Doğrulama başlatma (onaysız): yalnız gövde biçimi denetlenir; challenge üretmek yönlendirmeyi değiştirmez. */
  function tokenDomainBodyGuard(req, res, next) {
    if (!req.pat) return next();
    const check = validateTokenDomainBody(req.body);
    if (!check.ok) return reject(res, check.code === "PAT_FIELD_NOT_ALLOWED" ? 403 : 400, check.code, { field: check.field });
    return next();
  }

  return { tokenCreateGuard, tokenDomainGuard, tokenDomainBodyGuard };
}

import { VERSION } from "./config.js";

const PANEL_ORDER = "https://deployvera.com/clientarea";
const PANEL_TOKENS = "DeployVera panel > Settings > AI agent access";

/** API failure already translated into a message that is safe to show an LLM. */
export class ApiError extends Error {
  constructor(message, { status = 0, code = null, retryAfter = null, approval = null } = {}) {
    super(message);
    this.name = "ApiError";
    /** Set on APPROVAL_REQUIRED: { approvalId, approvalUrl, expiresAt, action }. */
    this.approval = approval;
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** Maps an API error response to a clear, actionable message. */
export function describeApiError(status, body, retryAfterHeader) {
  const code = typeof body?.code === "string" ? body.code : null;
  const detail = typeof body?.status === "string" ? body.status : typeof body?.message === "string" ? body.message : "";
  const retry = Number(retryAfterHeader ?? body?.retryAfterSeconds);
  const retryAfter = Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : null;

  if (code === "APPROVAL_REQUIRED") {
    return { code, retryAfter, message: "This action needs the user's approval in the DeployVera panel, but the API did not return an approval link. Ask the user to do it in the panel." };
  }
  if (code === "APPROVAL_PENDING") {
    return { code, retryAfter, message: "Approval is still pending: the user has not approved it yet. Show the user the approval link again, wait for them to confirm, then retry with the same approval_id (check_approval shows the status)." };
  }
  if (code === "APPROVAL_DENIED") {
    return { code, retryAfter, message: "The user denied this action. Do not retry it; ask the user how to proceed." };
  }
  if (code === "APPROVAL_EXPIRED") {
    return { code, retryAfter, message: "The approval expired (approvals last 10 minutes). Call the tool again without approval_id to get a new approval link." };
  }
  if (code === "APPROVAL_INVALID") {
    return { code, retryAfter, message: "This approval_id does not match the request (different project, build, key or token, or it was already used). Call the tool again without approval_id to get a new approval link." };
  }
  if (code === "PAT_INVALID" || (status === 401 && !code)) {
    return { code: code || "PAT_INVALID", retryAfter, message: `The DeployVera token is invalid, expired or revoked. Sign in again (OAuth clients do this automatically) or create a new one in ${PANEL_TOKENS} and update DEPLOYVERA_TOKEN.` };
  }
  if (code === "PAT_DISABLED") {
    return { code, retryAfter, message: "Agent access tokens are currently disabled on this DeployVera server." };
  }
  if (code === "PAT_SCOPE_MISSING") {
    const scope = typeof body?.scope === "string" ? body.scope : "a required";
    return { code, retryAfter, message: `This DeployVera connection does not have the "${scope}" permission. If you signed in with the browser, disconnect and reconnect DeployVera and keep "${scope}" selected on the consent screen; if you use a token, create one with the "${scope}" permission in ${PANEL_TOKENS}.` };
  }
  if (code === "PAT_ROUTE_NOT_ALLOWED") {
    return { code, retryAfter, message: "This action is not available to API tokens. Do it in the DeployVera panel instead." };
  }
  if (code === "ACCOUNT_REAUTH_REQUIRED") {
    return { code, retryAfter, message: "The API requires a recent account verification for this action. Do it in the DeployVera panel." };
  }
  if (code === "ADMIN_UNLOCK_REQUIRED") {
    return { code, retryAfter, message: "This project belongs to an admin account; API tokens cannot manage it." };
  }
  if (code === "AUTH_UNAVAILABLE" || code === "AUTHORIZATION_UNAVAILABLE") {
    return { code, retryAfter, message: "DeployVera authorization is temporarily unavailable. Retry later." };
  }
  if (status === 429 || code === "GITHUB_RATE_LIMITED") {
    const wait = retryAfter ? ` Retry in about ${retryAfter} seconds.` : " Retry in a minute.";
    return { code: code || "RATE_LIMITED", retryAfter, message: `Rate limited by DeployVera or the Git provider.${wait}` };
  }
  if (code === "QUOTA_EXCEEDED") {
    return { code, retryAfter, message: `This service has no free capacity for another project${Number.isFinite(body?.used) && Number.isFinite(body?.quota) ? ` (${body.used} of ${body.quota} app slots used)` : ""}. Call list_services to look for another service with free capacity. Buying or upgrading a plan is only possible in the DeployVera panel: ask the user to order a plan at ${PANEL_ORDER}.` };
  }
  if (code === "SERVICE_NOT_FOUND") {
    return { code, retryAfter, message: `Service not found among the user's own services. Call list_services for valid service ids. A plan can only be ordered in the DeployVera panel: ${PANEL_ORDER}.` };
  }
  if (code === "PLAN_NOT_DEPLOYABLE") {
    return { code, retryAfter, message: "This service's plan cannot run projects. Choose another service from list_services." };
  }
  if (code === "SERVICE_INACTIVE") {
    return { code, retryAfter, message: `This service is not active (suspended, unpaid or still being set up). Choose another service from list_services or ask the user to resolve billing in the panel: ${PANEL_ORDER}.` };
  }
  if (["GITHUB_REPO_FORBIDDEN", "GITLAB_REPO_FORBIDDEN", "GITEA_REPO_FORBIDDEN", "GITHUB_NOT_CONNECTED", "GITLAB_NOT_CONNECTED", "GITEA_NOT_CONNECTED", "GITHUB_RECONNECT_REQUIRED", "GITLAB_RECONNECT_REQUIRED", "GITEA_RECONNECT_REQUIRED", "GITHUB_REAUTH_REQUIRED", "REPO_HOST_FORBIDDEN"].includes(code)) {
    return { code, retryAfter, message: `The repository is not accessible with the user's connected Git account (${code}). Use a repository from list_repositories with its provider as source, or ask the user to connect or reconnect the Git provider in the DeployVera panel.` };
  }
  if (code === "PAT_FIELD_NOT_ALLOWED") {
    return { code, retryAfter, message: `This field cannot be set through an API token${body?.field ? ` (${String(body.field).slice(0, 40)})` : ""}. Environment variables are set afterwards with set_env_vars.` };
  }
  if (code === "CUSTOM_DOMAIN_OWNERSHIP_REQUIRED") {
    return { code, retryAfter, message: "Domain verification has not been started or has expired (challenges last about 30 minutes). Call start_domain_verification again and have the user create the DNS records." };
  }
  if (code === "CUSTOM_DOMAIN_OWNERSHIP_NOT_READY") {
    return { code, retryAfter, message: "DNS not verified yet: the TXT ownership record is not visible. Check the record from start_domain_verification, wait for DNS propagation (a few minutes, sometimes longer), then call set_domain again." };
  }
  if (code === "CUSTOM_DOMAIN_DNS_NOT_READY") {
    return { code, retryAfter, message: `DNS not verified yet: the domain does not point to DeployVera. ${detail ? `${detail}. ` : ""}Check the CNAME/A records from start_domain_verification, wait for DNS propagation, then call set_domain again.` };
  }
  if (code === "CUSTOM_DOMAIN_IN_USE") {
    return { code, retryAfter, message: "This domain is already used by another project." };
  }
  if (code === "CUSTOM_DOMAIN_TRIAL_FORBIDDEN") {
    return { code, retryAfter, message: `Custom domains are not available on trial plans. Upgrading a plan is only possible in the DeployVera panel: ${PANEL_ORDER}.` };
  }
  if (code === "CUSTOM_DOMAIN_NOT_CONNECTED") {
    return { code, retryAfter, message: "This project has no custom domain attached. Call start_domain_verification, then set_domain." };
  }
  if (status === 404) {
    return { code: code || "NOT_FOUND", retryAfter, message: `Not found${detail ? ` (${detail})` : ""}. Check the project_id / build_id; call list_projects to see valid project ids.` };
  }
  if (code === "COMMIT_DEPLOY_UNSUPPORTED") {
    return { code, retryAfter, message: "This project cannot deploy a specific commit (public repository source); deploy without commit_sha to build the branch head." };
  }
  if (code === "BUILD_IN_PROGRESS") {
    return { code, retryAfter, message: "A build is already in progress for this project. Call get_build with wait_seconds to follow it instead of starting another." };
  }
  if (code === "SERVICE_SUSPENDED" || code === "TRIAL_PAYMENT_REQUIRED") {
    return { code, retryAfter, message: "This project cannot be deployed until payment is resolved. Open the DeployVera panel to fix billing." };
  }
  if (status >= 500) {
    return { code: code || "SERVER_ERROR", retryAfter, message: `DeployVera API error (${status}${code ? `, ${code}` : ""}). Try again shortly.` };
  }
  return { code: code || `HTTP_${status}`, retryAfter, message: `DeployVera API rejected the request (${status}${code ? `, ${code}` : ""})${detail ? `: ${detail}` : ""}.` };
}

/**
 * Minimal DeployVera API client. The token is only ever put in the
 * Authorization header; it is never logged, returned or interpolated.
 */
export function createClient({ baseUrl, token, fetch: fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
  const origin = new URL(baseUrl).origin;

  async function request(method, path, { query, body, headers } = {}) {
    const url = new URL(baseUrl + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined) url.searchParams.set(k, String(v));
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": `deployvera-mcp/${VERSION}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(headers || {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new ApiError(
        timedOut
          ? `DeployVera API at ${origin} did not answer in time. Try again.`
          : `Could not reach the DeployVera API at ${origin}. Check the network connection and DEPLOYVERA_API_URL.`,
        { code: timedOut ? "TIMEOUT" : "NETWORK" },
      );
    }
    let parsed = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }
    if (!response.ok) {
      const info = describeApiError(response.status, parsed, response.headers?.get?.("retry-after"));
      const a = info.code === "APPROVAL_REQUIRED" && typeof parsed?.approvalId === "string" && typeof parsed?.approvalUrl === "string"
        ? { approvalId: parsed.approvalId, approvalUrl: parsed.approvalUrl, expiresAt: parsed.expiresAt ?? null, action: parsed.action ?? null }
        : null;
      throw new ApiError(info.message, { status: response.status, code: info.code, retryAfter: info.retryAfter, approval: a });
    }
    return parsed ?? {};
  }

  return {
    get: (path, query) => request("GET", path, { query }),
    post: (path, body = {}, headers) => request("POST", path, { body, headers }),
    patch: (path, body = {}, headers) => request("PATCH", path, { body, headers }),
    delete: (path, headers) => request("DELETE", path, { headers }),
  };
}

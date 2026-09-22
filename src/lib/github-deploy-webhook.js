import crypto from "node:crypto";

function parseTargets(value) {
  try {
    const targets = JSON.parse(value || "{}");
    return targets && typeof targets === "object" && !Array.isArray(targets) ? targets : {};
  } catch {
    return {};
  }
}

export function configuredInfrastructureTargets(
  targets = parseTargets(process.env.GITHUB_DEPLOY_WEBHOOK_TARGETS),
  branch = String(process.env.GITHUB_DEPLOY_BRANCH || "main"),
) {
  return Object.entries(targets)
}

const ACTIVE_DEPLOYMENT_STATUSES = new Set(["queued", "in_progress", "running"]);

/** Aynı commit bitmiş ya da hâlihazırda kuyruktaysa ikinci build açılmaz. */
export function deploymentHistoryContainsCommit(raw, commit) {
  const history = Array.isArray(raw) ? raw : (raw?.deployments ?? []);
  return history.some((entry) => {
    if (String(entry?.commit || "").toLowerCase() !== String(commit || "").toLowerCase()) return false;
    const status = String(entry?.status || "").toLowerCase();
    return status === "finished" || ACTIVE_DEPLOYMENT_STATUSES.has(status);
  });
}

export function verifyGitHubWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature?.startsWith("sha256=")) return false;
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const received = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  return received.length === expectedBytes.length && crypto.timingSafeEqual(received, expectedBytes);
}

/**
 * İmzalı GitHub push gövdesinden yalnızca kanonik depo ve dal kimliğini
 * çıkarır. Hangi deployment'ların tetikleneceği sabit environment listesiyle
 * değil veritabanındaki güncel repo+dal eşleşmesiyle belirlenir.
 */
export function pushCoordinates(payload) {
  if (!payload || payload.deleted || typeof payload.ref !== "string") return null;
  if (!payload.ref.startsWith("refs/heads/")) return null;

  const fullName = String(payload.repository?.full_name || "");
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(fullName)) return null;
  const installationId = String(payload.installation?.id ?? "");

  const branch = payload.ref.slice("refs/heads/".length);
  if (
    !branch ||
    branch.length > 100 ||
    !/^[a-z0-9][a-z0-9._/-]*$/i.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.endsWith("/") ||
    branch.endsWith(".")
  ) {
    return null;
  }

  return { fullName, branch, installationId };
}

/**
 * DeployVera'nın müşteri deployment tablosunda bulunmayan kendi kontrol
 * veritabanı eşleşmesini kullanır; bu liste yalnız eşleşme yoksa çağrılır.
 */
  push,
  targets = parseTargets(process.env.GITHUB_DEPLOY_WEBHOOK_TARGETS),
  branch = String(process.env.GITHUB_DEPLOY_BRANCH || "main"),
) {
}

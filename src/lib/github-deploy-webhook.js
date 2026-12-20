import crypto from "node:crypto";

function parseTargets(value) {
  try {
    const targets = JSON.parse(value || "{}");
    return targets && typeof targets === "object" && !Array.isArray(targets) ? targets : {};
  } catch {
    return {};
  }
}

const UUID_PATTERN = /^[a-z0-9]+$/i;
const REPO_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

/**
 * Bir depo için hedefler: "uuid", ["uuid", ...] ya da
 * { uuid, paths: ["adminer/"] }. `paths` verilen hedef yalnız o yollara
 * dokunan push'ta deploy edilir (aynı depodan derlenen yan uygulamalar).
 */
function targetEntries(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.flatMap((entry) => {
    if (typeof entry === "string") return UUID_PATTERN.test(entry) ? [{ uuid: entry, paths: [] }] : [];
    if (!entry || typeof entry !== "object" || !UUID_PATTERN.test(String(entry.uuid ?? ""))) return [];
    const paths = Array.isArray(entry.paths)
      ? entry.paths.filter((path) => typeof path === "string" && path.length > 0 && !path.startsWith("/"))
      : [];
    return [{ uuid: entry.uuid, paths }];
  });
}

export function configuredInfrastructureTargets(
  targets = parseTargets(process.env.GITHUB_DEPLOY_WEBHOOK_TARGETS),
  branch = String(process.env.GITHUB_DEPLOY_BRANCH || "main"),
) {
  return Object.entries(targets)
    .filter(([fullName]) => REPO_PATTERN.test(fullName))
    .flatMap(([fullName, value]) => targetEntries(value).map((entry) => ({ fullName, branch, ...entry })));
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
  // Yalnız GitHub App webhook'ları installation taşır; depo webhook'larında boş kalır.
  const installationId = String(payload.installation?.id ?? "");
  if (installationId && !/^[1-9][0-9]*$/.test(installationId)) return null;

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

/** Push gövdesindeki commit'lerde değişen dosya yolları. */
export function pushChangedFiles(payload) {
  const commits = Array.isArray(payload?.commits) ? payload.commits : [];
  return commits.flatMap((commit) => ["added", "modified", "removed"]
    .flatMap((kind) => (Array.isArray(commit?.[kind]) ? commit[kind] : [])))
    .filter((file) => typeof file === "string");
}

/**
 * DeployVera'nın müşteri deployment tablosunda bulunmayan kendi kontrol
 * düzlemi uygulamaları için geriye uyumlu hedefler. Müşteri projeleri dinamik
 * veritabanı eşleşmesini kullanır; bu liste yalnız eşleşme yoksa çağrılır.
 * Yol filtresi olan hedef yalnız ilgili dosyalar değiştiyse döner.
 */
export function configuredInfrastructureTargetsForPush(
  push,
  changedFiles = [],
  targets = parseTargets(process.env.GITHUB_DEPLOY_WEBHOOK_TARGETS),
  branch = String(process.env.GITHUB_DEPLOY_BRANCH || "main"),
) {
  if (!push || push.branch !== branch) return [];
  return targetEntries(targets[push.fullName])
    .filter((entry) => entry.paths.length === 0
      || changedFiles.some((file) => entry.paths.some((path) => file.startsWith(path))))
    .map((entry) => entry.uuid);
}

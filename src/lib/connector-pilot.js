import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import sql from "../config/db.js";
import * as coolify from "./coolify.js";
import { applyResourceLimits } from "./runtime.js";
import {
  deploymentResourceShare,
  serviceResourcePoolMutationsBlocked,
} from "./deployment-resources.js";

const execFileAsync = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BRANCH = /^[a-z0-9][a-z0-9._/-]*$/i;
const SHA1_OR_256 = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const MAX_CLOCK_SKEW_SECONDS = 300;
const MIRROR_ROOT = path.resolve(process.env.CONNECTOR_MIRROR_ROOT || "/app/.data/connector-mirrors");

export class ConnectorPilotError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const isEnabled = () => process.env.CONNECTOR_PILOT_ENABLED === "true";

// Connector sahibinin hesabı engelli mi? (Örnek Workspace: süresi dolmuş / kapatılmış geçici hesap.)
// Engel kodu ya da null; hata fırlatırsa istek reddedilir (kapalı başarısız).
let ownerBlockLookup = async () => null;
export function setConnectorOwnerBlockLookup(lookup) {
  ownerBlockLookup = typeof lookup === "function" ? lookup : async () => null;
}
async function requireOwnerAllowed(userId) {
  if (await ownerBlockLookup(userId)) {
    throw new ConnectorPilotError("CONNECTOR_OWNER_BLOCKED", "Connector sahibinin hesabı kapalı", 403);
  }
}

function requireEnabled() {
  if (!isEnabled()) {
    throw new ConnectorPilotError("CONNECTOR_PILOT_DISABLED", "Connector pilotu etkin değil", 404);
  }
}

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

function safeEqualHex(left, right) {
  if (!/^[0-9a-f]{64}$/i.test(String(left)) || !/^[0-9a-f]{64}$/i.test(String(right))) return false;
  return crypto.timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function normalizeBranch(value) {
  const branch = String(value || "main").trim();
  if (branch.length > 100 || !BRANCH.test(branch) || branch.includes("..") || branch.includes("//")) {
    throw new ConnectorPilotError("CONNECTOR_BRANCH_INVALID", "Git dalı geçersiz");
  }
  return branch;
}

/**
 * Bu adres yalnız Connector'ın müşteri LAN'ında kullanacağı izin girdisidir;
 * API/Coolify hiçbir zaman bu adrese bağlanmaz. Pilot yine de tek, açıkça
 * yapılandırılmış kurum içi depoyla sınırlı olsun diye biçimi dar tutuyoruz.
 * Public repolar için HTTP(S) desteklenir; kimlik bilgisi taşıyan URL'ler
 * hiçbir koşulda kabul edilmez.
 */
export function normalizePrivateRepository(value) {
  const input = String(value || "").trim();
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ConnectorPilotError("CONNECTOR_REPOSITORY_INVALID", "Repo URL'si geçersiz");
  }
  if (!["ssh:", "http:", "https:"].includes(url.protocol) || !url.hostname || !url.pathname || url.password || url.hash || url.search) {
    throw new ConnectorPilotError("CONNECTOR_REPOSITORY_INVALID", "Repo ssh://, http:// veya https:// biçiminde olmalı");
  }
  if (url.protocol === "ssh:" && !url.username) {
    throw new ConnectorPilotError("CONNECTOR_REPOSITORY_INVALID", "SSH kullanıcı adı gerekli");
  }
  if (url.protocol !== "ssh:" && url.username) {
    throw new ConnectorPilotError("CONNECTOR_REPOSITORY_INVALID", "HTTP(S) repo adresinde kullanıcı adı taşınamaz");
  }
  const host = url.hostname.toLowerCase();
  const privateIpv4 = isIP(host) === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);
  const privateName = !host.includes(".") || /\.(?:local|lan|internal|home\.arpa)$/.test(host);
  if (!privateIpv4 && !privateName) {
    throw new ConnectorPilotError(
      "CONNECTOR_REPOSITORY_NOT_PRIVATE",
      "Pilot yalnız özel IPv4 veya kurum içi DNS deposunu kabul eder",
    );
  }
  return url.toString();
}

function validatePublicKey(pem) {
  const value = String(pem || "");
  if (value.length > 1000) throw new ConnectorPilotError("CONNECTOR_KEY_INVALID", "Connector anahtarı geçersiz");
  try {
    const key = crypto.createPublicKey(value);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("wrong key type");
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    throw new ConnectorPilotError("CONNECTOR_KEY_INVALID", "Ed25519 açık anahtarı geçersiz");
  }
}

async function audit(connectorId, event, detail = {}, ip = null) {
  await sql`
    INSERT INTO connector_pilot_audit (connector_id, event, detail, ip)
    VALUES (${connectorId}, ${event}, ${sql.json(detail)}, ${ip})
  `;
}

async function resolveUser(identifier) {
  const value = String(identifier || "").trim();
  if (UUID.test(value)) {
    return sql.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${value}, true)`;
      const [user] = await tx`SELECT id, email FROM users WHERE id = ${value}`;
      return user;
    });
  }
  const [user] = await sql`SELECT id, email FROM auth_find_by_email(${value})`;
  return user;
}

/** Yönetici tarafından sunucu içinde çalıştırılan tek müşteri kurulum komutu. */
export async function issueEnrollment({ user, repositoryUrl, branch = "main", ttlMinutes = 30 }) {
  requireEnabled();
  const owner = await resolveUser(user);
  if (!owner) throw new ConnectorPilotError("CONNECTOR_USER_NOT_FOUND", "Kullanıcı bulunamadı", 404);

  const repo = normalizePrivateRepository(repositoryUrl);
  const normalizedBranch = normalizeBranch(branch);
  const enrollmentCode = randomToken(24);
  const cloneToken = randomToken(32);
  const ttl = Math.max(5, Math.min(120, Number(ttlMinutes) || 30));

  const [connector] = await sql`
    INSERT INTO connector_pilot (
      user_id, repository_url, branch, enrollment_code_hash,
      enrollment_expires_at, clone_token_hash
    ) VALUES (
      ${owner.id}, ${repo}, ${normalizedBranch}, ${sha256(enrollmentCode)},
      NOW() + (${ttl} * INTERVAL '1 minute'), ${sha256(cloneToken)}
    )
    ON CONFLICT (singleton) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      repository_url = EXCLUDED.repository_url,
      branch = EXCLUDED.branch,
      enrollment_code_hash = EXCLUDED.enrollment_code_hash,
      enrollment_expires_at = EXCLUDED.enrollment_expires_at,
      clone_token_hash = EXCLUDED.clone_token_hash,
      enrolled_at = NULL,
      signing_public_key = NULL,
      last_request_ts = 0,
      last_sync_at = NULL,
      last_commit = NULL,
      last_bundle_sha256 = NULL,
      revoked_at = NULL,
      updated_at = NOW()
    RETURNING id, user_id, repository_url, branch, enrollment_expires_at
  `;
  await audit(connector.id, "ENROLLMENT_ISSUED", { userId: owner.id, repositoryUrl: repo, branch: normalizedBranch });
  return { ...connector, userEmail: owner.email, enrollmentCode, cloneToken };
}

export async function enroll({ code, publicKey, repositoryUrl }, ip = null) {
  requireEnabled();
  const codeHash = sha256(String(code || ""));
  const key = validatePublicKey(publicKey);
  const repo = normalizePrivateRepository(repositoryUrl);
  const [connector] = await sql`
    UPDATE connector_pilot
    SET signing_public_key = ${key}, enrolled_at = NOW(), updated_at = NOW(),
        enrollment_code_hash = ${sha256(randomToken(32))}
    WHERE enrollment_code_hash = ${codeHash}
      AND enrollment_expires_at > NOW()
      AND enrolled_at IS NULL
      AND revoked_at IS NULL
      AND repository_url = ${repo}
    RETURNING id, repository_url, branch
  `;
  if (!connector) throw new ConnectorPilotError("CONNECTOR_ENROLLMENT_INVALID", "Kayıt kodu geçersiz veya süresi dolmuş", 401);
  await audit(connector.id, "ENROLLED", {}, ip);
  return connector;
}

/** İmza metni hem ajan hem API tarafında byte-byte aynıdır. */
export function signaturePayload(connectorId, timestamp, digest) {
  return `${connectorId}\n${timestamp}\n${digest}`;
}

export async function authenticateUpload(headers, body, ip = null) {
  requireEnabled();
  if (!Buffer.isBuffer(body)) {
    throw new ConnectorPilotError("CONNECTOR_CONTENT_TYPE_INVALID", "application/octet-stream gerekli", 415);
  }
  const connectorId = String(headers["x-connector-id"] || "");
  const timestamp = Number(headers["x-connector-timestamp"]);
  const digest = String(headers["x-connector-digest"] || "").toLowerCase();
  const signature = String(headers["x-connector-signature"] || "");
  if (!UUID.test(connectorId) || !Number.isInteger(timestamp) || !signature || !safeEqualHex(digest, sha256(body))) {
    throw new ConnectorPilotError("CONNECTOR_SIGNATURE_INVALID", "Connector imzası geçersiz", 401);
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > MAX_CLOCK_SKEW_SECONDS) {
    throw new ConnectorPilotError("CONNECTOR_CLOCK_SKEW", "Connector saati sunucuyla eşleşmiyor", 401);
  }
  const [connector] = await sql`
    SELECT id, user_id, repository_url, branch, signing_public_key, last_request_ts
    FROM connector_pilot WHERE id = ${connectorId} AND enrolled_at IS NOT NULL AND revoked_at IS NULL
  `;
  if (!connector?.signing_public_key) throw new ConnectorPilotError("CONNECTOR_UNKNOWN", "Connector bulunamadı", 401);
  await requireOwnerAllowed(connector.user_id);
  let verified = false;
  try {
    verified = crypto.verify(
      null,
      Buffer.from(signaturePayload(connectorId, timestamp, digest)),
      connector.signing_public_key,
      Buffer.from(signature, "base64url"),
    );
  } catch {
    verified = false;
  }
  if (!verified) throw new ConnectorPilotError("CONNECTOR_SIGNATURE_INVALID", "Connector imzası geçersiz", 401);

  // Aynı saniyedeki ikinci istek dahil tekrar oynatmayı atomik olarak reddet.
  const updated = await sql`
    UPDATE connector_pilot SET last_request_ts = ${timestamp}, updated_at = NOW()
    WHERE id = ${connectorId} AND last_request_ts < ${timestamp} AND revoked_at IS NULL
    RETURNING id
  `;
  if (!updated.length) {
    await audit(connectorId, "REPLAY_REJECTED", { timestamp }, ip);
    throw new ConnectorPilotError("CONNECTOR_REPLAY_REJECTED", "Tekrarlanan Connector isteği reddedildi", 409);
  }
  return { ...connector, digest };
}

function pathsFor(connectorId) {
  const base = path.join(MIRROR_ROOT, connectorId);
  return { base, bundle: path.join(base, "latest.bundle"), mirror: path.join(base, "repo.git") };
}

export async function acceptBundle(connector, body, { commit, ip = null } = {}) {
  if (!Buffer.isBuffer(body) || body.length < 32 || !body.subarray(0, 16).toString().startsWith("# v2 git bundle")) {
    throw new ConnectorPilotError("CONNECTOR_BUNDLE_INVALID", "Geçerli bir Git bundle gerekli");
  }
  const normalizedCommit = String(commit || "").toLowerCase();
  if (!SHA1_OR_256.test(normalizedCommit)) {
    throw new ConnectorPilotError("CONNECTOR_COMMIT_INVALID", "Commit kimliği geçersiz");
  }

  const paths = pathsFor(connector.id);
  const nonce = randomToken(8);
  const tmpBundle = `${paths.bundle}.${nonce}.tmp`;
  const tmpMirror = `${paths.mirror}.${nonce}.tmp`;
  const oldMirror = `${paths.mirror}.${nonce}.old`;
  let movedOldMirror = false;
  let installedNewMirror = false;
  await mkdir(paths.base, { recursive: true, mode: 0o700 });
  await writeFile(tmpBundle, body, { mode: 0o600 });
  try {
    await execFileAsync("git", ["bundle", "verify", tmpBundle], { timeout: 60_000 });
    await execFileAsync("git", ["clone", "--mirror", tmpBundle, tmpMirror], { timeout: 120_000 });
    await execFileAsync("git", ["--git-dir", tmpMirror, "update-server-info"], { timeout: 60_000 });
    await rename(paths.mirror, oldMirror).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    try {
      await stat(oldMirror);
      movedOldMirror = true;
    } catch {
      movedOldMirror = false;
    }
    await rename(tmpMirror, paths.mirror);
    installedNewMirror = true;
    await rename(tmpBundle, paths.bundle);
    await rm(oldMirror, { recursive: true, force: true });
  } catch (error) {
    if (movedOldMirror && !installedNewMirror) {
      await rename(oldMirror, paths.mirror).catch(() => {});
    }
    await Promise.all([
      rm(tmpBundle, { force: true }),
      rm(tmpMirror, { recursive: true, force: true }),
    ]);
    throw new ConnectorPilotError("CONNECTOR_BUNDLE_INVALID", `Git paketi doğrulanamadı: ${error.message}`, 422);
  }

  await sql`
    UPDATE connector_pilot
    SET last_sync_at = NOW(), last_commit = ${normalizedCommit},
        last_bundle_sha256 = ${connector.digest}, updated_at = NOW()
    WHERE id = ${connector.id}
  `;
  await audit(connector.id, "SYNC_COMPLETED", { commit: normalizedCommit, bytes: body.length, sha256: connector.digest }, ip);
  return { commit: normalizedCommit, bytes: body.length, sha256: connector.digest };
}

export async function mirrorAsset(token, requestedPath) {
  requireEnabled();
  const [connector] = await sql`
    SELECT id, user_id, last_sync_at FROM connector_pilot
    WHERE clone_token_hash = ${sha256(String(token || ""))} AND revoked_at IS NULL
  `;
  if (!connector?.last_sync_at) throw new ConnectorPilotError("CONNECTOR_MIRROR_NOT_FOUND", "Ayna henüz hazır değil", 404);
  await requireOwnerAllowed(connector.user_id);

  const relative = String(requestedPath || "").replace(/^\/+/, "");
  if (!relative || relative.includes("\\") || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new ConnectorPilotError("CONNECTOR_ASSET_NOT_FOUND", "Git nesnesi bulunamadı", 404);
  }
  // Dumb HTTP klonu için gereken salt-okunur dosyalar. config/hooks gibi
  // sunucu içi dosyalar hiçbir zaman servis edilmez.
  const allowed = /^(?:HEAD|packed-refs|info\/refs|objects\/info\/(?:packs|alternates)|objects\/[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})|objects\/pack\/pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(?:pack|idx))$/i;
  if (!allowed.test(relative)) throw new ConnectorPilotError("CONNECTOR_ASSET_NOT_FOUND", "Git nesnesi bulunamadı", 404);
  const file = path.join(pathsFor(connector.id).mirror, relative);
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not file");
  } catch {
    throw new ConnectorPilotError("CONNECTOR_ASSET_NOT_FOUND", "Git nesnesi bulunamadı", 404);
  }
  return { file, relative };
}

export async function pilotStatus() {
  requireEnabled();
  const [connector] = await sql`
    SELECT c.id, c.user_id, c.repository_url, c.branch,
           c.enrollment_expires_at, c.enrolled_at, c.last_sync_at,
           c.last_commit, c.last_bundle_sha256, c.revoked_at, c.created_at, c.updated_at
    FROM connector_pilot c WHERE c.singleton = TRUE
  `;
  if (!connector) return null;
  const owner = await resolveUser(connector.user_id);
  const auditRows = await sql`
    SELECT event, detail, ip, created_at FROM connector_pilot_audit
    WHERE connector_id = ${connector.id} ORDER BY created_at DESC LIMIT 30
  `;
  return { ...connector, user_email: owner?.email || null, audit: auditRows };
}

export async function revokePilot() {
  requireEnabled();
  const [connector] = await sql`
    UPDATE connector_pilot SET revoked_at = NOW(), updated_at = NOW()
    WHERE singleton = TRUE AND revoked_at IS NULL RETURNING id
  `;
  if (!connector) return false;
  await audit(connector.id, "REVOKED");
  return true;
}

export async function rotateCloneToken() {
  requireEnabled();
  const cloneToken = randomToken(32);
  const [connector] = await sql`
    UPDATE connector_pilot SET clone_token_hash = ${sha256(cloneToken)}, updated_at = NOW()
    WHERE singleton = TRUE AND revoked_at IS NULL RETURNING id
  `;
  if (!connector) throw new ConnectorPilotError("CONNECTOR_NOT_FOUND", "Etkin Connector bulunamadı", 404);
  await audit(connector.id, "CLONE_TOKEN_ROTATED");
  return { connectorId: connector.id, cloneToken };
}

/**
 * Coolify'da elle oluşturulan uygulamayı normal DeployVera hizmet kaydına
 * bağlar. Pilot kendi kendine kaynak sağlamaz; bu dar komut yalnız mevcut
 * uygulamanın kimliğini kaydeder ve müşteri/admin operasyon ekranlarını açar.
 */
export async function attachDeployment({ serviceId, coolifyAppUuid, name, port = 3000, domain = null, buildPack = "railpack" }) {
  requireEnabled();
  if (!UUID.test(String(serviceId || ""))) {
    throw new ConnectorPilotError("CONNECTOR_SERVICE_INVALID", "Hizmet kimliği geçersiz");
  }
  const appUuid = String(coolifyAppUuid || "").trim();
  if (!/^[a-z0-9_-]{6,100}$/i.test(appUuid)) {
    throw new ConnectorPilotError("CONNECTOR_ENGINE_APP_INVALID", "VeraCore Engine uygulama kimliği geçersiz");
  }
  const displayName = String(name || "").trim().normalize("NFC");
  if (!displayName || displayName.length > 80 || /[\u0000-\u001f\u007f]/.test(displayName)) {
    throw new ConnectorPilotError("CONNECTOR_DEPLOYMENT_NAME_INVALID", "Proje adı 1-80 karakter olmalı");
  }
  const appPort = Number(port);
  if (!Number.isInteger(appPort) || appPort < 1 || appPort > 65535) {
    throw new ConnectorPilotError("CONNECTOR_PORT_INVALID", "Port 1-65535 aralığında olmalı");
  }
  const packs = new Set(["nixpacks", "dockerfile", "static", "railpack"]);
  if (!packs.has(buildPack)) throw new ConnectorPilotError("CONNECTOR_BUILD_PACK_INVALID", "Build pack geçersiz");
  let normalizedDomain = null;
  if (domain) {
    try {
      const parsed = new URL(String(domain));
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.pathname !== "/") throw new Error();
      normalizedDomain = parsed.origin;
    } catch {
      throw new ConnectorPilotError("CONNECTOR_DOMAIN_INVALID", "Domain https://app.example.com biçiminde olmalı");
    }
  }

  const [connector] = await sql`
    SELECT id, user_id, branch FROM connector_pilot
    WHERE singleton = TRUE AND enrolled_at IS NOT NULL AND revoked_at IS NULL
  `;
  if (!connector) throw new ConnectorPilotError("CONNECTOR_NOT_FOUND", "Etkin Connector bulunamadı", 404);

  let attachedResourcePool = false;
  const deployment = await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${String(connector.user_id)}, true)`;
    const [service] = await tx`
      SELECT s.id, s.status, s.app_quota, s.cpu_limit, s.memory_mb, s.disk_gb,
             s.resource_pool_state, s.resource_pool_activated_at,
             s.resource_pool_cpu_limit, s.resource_pool_memory_mb,
             s.disk_pool_state, s.disk_pool_activated_at, s.disk_pool_disk_gb,
             p.kind AS plan_kind
      FROM services s JOIN plans p ON p.id = s.plan_id
      WHERE s.id = ${serviceId}
      FOR UPDATE OF s
    `;
    if (!service || service.plan_kind !== "CONTAINER" || service.status !== "ACTIVE") {
      throw new ConnectorPilotError("CONNECTOR_SERVICE_UNAVAILABLE", "Etkin konteyner hizmeti bulunamadı", 404);
    }
    if (serviceResourcePoolMutationsBlocked(service)) {
      throw new ConnectorPilotError(
        "RESOURCE_POOL_MAINTENANCE",
        "Hizmet kaynak havuzu hazırlanıyor; lütfen kısa süre sonra tekrar deneyin",
        409,
      );
    }
    await tx`
      DELETE FROM deployment_capacity_reservations
      WHERE service_id = ${service.id} AND expires_at <= NOW()
    `;
    const [{ deployments, reservations }] = await tx`
      SELECT
        (SELECT count(*)::int FROM deployments WHERE service_id = ${service.id}) AS deployments,
        (SELECT count(*)::int FROM deployment_capacity_reservations
         WHERE service_id = ${service.id} AND expires_at > NOW()) AS reservations
    `;
    if (deployments + reservations >= service.app_quota) {
      throw new ConnectorPilotError("CONNECTOR_QUOTA_EXCEEDED", "Hizmetin dağıtım kotası dolu", 409);
    }
    const resourceShare = deploymentResourceShare(service, deployments + reservations + 1);
    attachedResourcePool = resourceShare.resourcePool;
    await coolify.setApplicationResourceLimits(appUuid, resourceShare);
    const [row] = await tx`
      INSERT INTO deployments (
        service_id, user_id, name, repo_url, branch, build_pack, port, domain,
        status, auto_deploy, coolify_app_uuid, source_provider,
        assigned_cpu, assigned_memory_mb, assigned_disk_gb, resource_limits_applied_at
      ) VALUES (
        ${service.id}, ${connector.user_id}, ${displayName},
        ${`connector://pilot/${connector.id}`}, ${connector.branch}, ${buildPack},
        ${appPort}, ${normalizedDomain}, ${"QUEUED"}, ${false}, ${appUuid}, ${"CONNECTOR"},
        ${resourceShare.cpus}, ${resourceShare.memoryMb}, ${resourceShare.diskGb}, NOW()
      )
      RETURNING *
    `;
    return row;
  });
  if (attachedResourcePool) {
    // Connector kaynağı önceden var olan bir Coolify uygulamasıdır. Parent
    // ayarı yalnız PATCH ile çalışan konteynere geçmez; DB sahiplik kaydı
    // oluştuktan sonra recreate edilerek host denetimine alınır.
    await coolify.restartApplication(appUuid);
  }
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${String(connector.user_id)}, true)`;
    const [service] = await tx`
      SELECT id, cpu_limit, memory_mb, disk_gb, resource_pool_state,
             resource_pool_activated_at, resource_pool_cpu_limit, resource_pool_memory_mb,
             disk_pool_state, disk_pool_activated_at, disk_pool_disk_gb
      FROM services WHERE id = ${serviceId}
    `;
    const rows = await tx`
      SELECT id, coolify_app_uuid, runtime, engine_workload_id FROM deployments
      WHERE service_id = ${serviceId}
        AND COALESCE(coolify_resource_kind, 'APPLICATION') = 'APPLICATION'
      ORDER BY created_at
    `;
    const share = deploymentResourceShare(service, rows.length);
    for (const row of rows) {
      await applyResourceLimits(row, share);
      await tx`
        UPDATE deployments
        SET assigned_cpu = ${share.cpus}, assigned_memory_mb = ${share.memoryMb},
            assigned_disk_gb = ${share.diskGb}, resource_limits_applied_at = NOW(),
            updated_at = NOW()
        WHERE id = ${row.id}
      `;
    }
  }).catch((error) => {
    console.warn(`[connector-pilot] hizmet kaynak payı daha sonra uzlaştırılacak: ${error.message}`);
  });
  await audit(connector.id, "DEPLOYMENT_ATTACHED", { deploymentId: deployment.id, serviceId, coolifyAppUuid: appUuid });
  return deployment;
}

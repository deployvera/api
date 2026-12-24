// Arşiv yükleme (ZIP, tar, tar.gz): arşiv güvenle açılır, tek commit'lik bir Git deposuna çevrilir ve API diskinde saklanır.
// Dosya adları "zip-*" kalır; kaynak sağlayıcı `ZIP`, ortam değişkenleri `ZIP_UPLOAD_*`, uç nokta `/deployments/zip-uploads` (sözleşme sabit).
// Coolify yalnız git URL'i klonlayabildiği için depo, API'nin /api/zip-source/git/<id> uç noktasından
// (Basic parola = sunucu anahtarından türetilen HMAC) smart-HTTP ile sunulur.
// Özellik ZIP_UPLOAD_ENABLED=true olmadıkça yeni yükleme/proje kabul etmez; var olan projelerin klonu çalışmaya devam eder.
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import sql from "../config/db.js";
import { blindIndex } from "../config/crypto.js";
import { withUser } from "./db-context.js";
import { DEFAULT_ZIP_LIMITS, extractZip, ZipError } from "./zip-archive.js";
import { extractTar, isGzip, isTar } from "./tar-archive.js";

const execFileAsync = promisify(execFile);
const MIB = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ZIP_BRANCH = "main";
const MAX_BLOB_BYTES = MIB;

/** Kullanıcıya dönen sabit Türkçe iletiler (panel kendi 5 dilli metnini kodla eşler). İç yol/ortam bilgisi taşımaz. */
export const ZIP_MESSAGES = Object.freeze({
  ZIP_UPLOAD_DISABLED: "Arşiv yükleme bu ortamda kapalı",
  ZIP_UPLOAD_NOT_CONFIGURED: "Arşiv yükleme sunucuda yapılandırılmamış",
  ZIP_INVALID: "Dosya geçerli bir ZIP, tar veya tar.gz arşivi değil",
  ZIP_EMPTY: "Arşivde dağıtılacak dosya yok",
  ZIP_TOO_LARGE: "Arşiv dosyası izin verilen boyutu aşıyor",
  ZIP_TOO_MANY_FILES: "Arşivde izin verilenden fazla dosya var",
  ZIP_EXPANDED_TOO_LARGE: "Arşiv açıldığında izin verilen toplam boyutu aşıyor",
  ZIP_RATIO_TOO_HIGH: "Sıkıştırma oranı olağandışı yüksek; arşiv reddedildi",
  ZIP_ENCRYPTED: "Parolalı (şifreli) ZIP arşivleri desteklenmiyor",
  ZIP_UNSUPPORTED: "Bu arşiv biçimi desteklenmiyor (zip64, çok parçalı, seyrek dosya veya desteklenmeyen sıkıştırma)",
  ZIP_UNSAFE_PATH: "Arşivde güvenli olmayan bir dosya yolu var",
  ZIP_FORBIDDEN_ENTRY: "Arşivde .git dizini bulunamaz",
  ZIP_DUPLICATE_ENTRY: "Arşivde aynı yola düşen birden fazla girdi var",
  ZIP_SYMLINK: "Arşivde sembolik veya sert bağlantı bulunamaz",
  ZIP_SPECIAL_FILE: "Arşivde aygıt, fifo gibi özel dosya türü bulunamaz",
  ZIP_CORRUPT: "Arşiv bozuk",
  ZIP_UPLOAD_BUSY: "Devam eden bir yüklemeniz var; bitmesini bekleyin",
  ZIP_UPLOAD_QUOTA: "Kullanılmamış arşiv yüklemeleriniz dolu; önce bir proje oluşturun",
  ZIP_STORAGE_FULL: "Arşiv yükleme depolaması şu an dolu; daha sonra tekrar deneyin",
  ZIP_UPLOAD_NOT_FOUND: "Arşiv yüklemesi bulunamadı veya süresi doldu",
  ZIP_UPLOAD_USED: "Bu arşiv yüklemesi zaten bir projeye bağlı",
  ZIP_MANIFEST_INVALID: "package.json geçerli JSON değil",
  DEPLOYMENT_POLICY_BLOCKED: "Yüklenen içerik kullanım kurallarıyla uyuşmuyor; yayın engellendi",
  ZIP_UPLOAD_FAILED: "Arşiv yüklemesi işlenemedi",
});
export const zipMessage = (code) => ZIP_MESSAGES[code] || ZIP_MESSAGES.ZIP_UPLOAD_FAILED;

function boundedInt(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export const isEnabled = (env = process.env) => env.ZIP_UPLOAD_ENABLED === "true";
export const uploadRoot = (env = process.env) => path.resolve(env.ZIP_UPLOAD_ROOT || "/app/.data/zip-uploads");
const ttlHours = (env = process.env) => boundedInt(env.ZIP_UPLOAD_TTL_HOURS, 24, 1, 24 * 14);
const maxTotalBytes = (env = process.env) => boundedInt(env.ZIP_UPLOAD_MAX_TOTAL_MB, 5000, 1, 1_000_000) * MIB;

// Plan kademesi: ücretli etkin hizmeti (ya da yönetici hesabı) olan kullanıcı ortam sınırlarını kullanır; ücretsiz/armağan
// hesaplar bu daha dar sınırların altında kalır (ortam sınırı daha düşükse o geçerlidir). Sunucu tarafında zorlanır.
const FREE_TIER = Object.freeze({ archiveMb: 20, expandedMb: 100, entries: 2000, pending: 1 });

export function zipUploadLimits(env = process.env, { paid = false } = {}) {
  const envExpanded = boundedInt(env.ZIP_UPLOAD_MAX_EXPANDED_MB, 250, 1, 2048);
  const envArchive = boundedInt(env.ZIP_UPLOAD_MAX_MB, 50, 1, 200);
  const envEntries = boundedInt(env.ZIP_UPLOAD_MAX_ENTRIES, 5000, 1, 20_000);
  const maxExpandedBytes = (paid ? envExpanded : Math.min(envExpanded, FREE_TIER.expandedMb)) * MIB;
  return {
    ...DEFAULT_ZIP_LIMITS,
    maxArchiveBytes: (paid ? envArchive : Math.min(envArchive, FREE_TIER.archiveMb)) * MIB,
    maxExpandedBytes,
    maxFileBytes: Math.min(DEFAULT_ZIP_LIMITS.maxFileBytes, maxExpandedBytes),
    maxEntries: paid ? envEntries : Math.min(envEntries, FREE_TIER.entries),
  };
}
const maxPending = (env = process.env, { paid = false } = {}) => {
  const configured = boundedInt(env.ZIP_UPLOAD_MAX_PENDING_PER_USER, 3, 1, 20);
  return paid ? configured : Math.min(configured, FREE_TIER.pending);
};

/** Kullanıcının kademesi: yönetici ya da ücretli etkin hizmeti olan hesap `paid`. Veritabanı hatasında dar kademeye düşer. */
export async function hasPaidTier(user, store = databaseStore) {
  if (user?.role === "admin") return true;
  try { return await store.paid(user.id); } catch { return false; }
}

/** Coolify'ın erişeceği genel API adresi (Gitea klon vekiliyle aynı kaynaklar). */
export const cloneBase = (env = process.env) =>
  env.ZIP_CLONE_API_URL || env.GITEA_CLONE_API_URL || env.GITEA_CALLBACK_URL || env.GITEA_DEPLOY_WEBHOOK_URL || env.CONNECTOR_PUBLIC_API_URL || "";

/** Panel yalnız bu değer true iken ZIP seçeneğini gösterir. */
export function capabilities(env = process.env, { paid = false } = {}) {
  const limits = zipUploadLimits(env, { paid });
  const enabled = isEnabled(env) && Boolean(cloneBase(env));
  return {
    enabled,
    ...(enabled ? {
      maxUploadBytes: limits.maxArchiveBytes, maxExpandedBytes: limits.maxExpandedBytes, maxFiles: limits.maxEntries,
      maxFileBytes: limits.maxFileBytes, maxDepth: limits.maxDepth, maxRatio: limits.maxRatio, ttlHours: ttlHours(env),
      formats: ["zip", "tar", "tar.gz"], tier: paid ? "paid" : "free",
    } : {}),
  };
}

function requireEnabled(env = process.env) {
  if (!isEnabled(env)) throw new ZipError("ZIP_UPLOAD_DISABLED", 404);
  if (!cloneBase(env)) throw new ZipError("ZIP_UPLOAD_NOT_CONFIGURED", 503);
}

export const repoUrlFor = (uploadId) => `zip://${uploadId}`;
export function parseRepoUrl(value) {
  const match = /^zip:\/\/([0-9a-f-]{36})$/i.exec(String(value || "").trim());
  return match && UUID.test(match[1]) ? match[1].toLowerCase() : null;
}

const repoDirFor = (uploadId, env = process.env) => path.join(uploadRoot(env), uploadId, "repo.git");

// --- Klon kimliği ve URL -------------------------------------------------------------------------------------

export const clonePassword = (uploadId) => blindIndex(`deployvera:zip-clone:v1:${uploadId}`);

export function validCloneAuthorization(header, uploadId) {
  if (!/^Basic [A-Za-z0-9+/=]+$/.test(String(header || ""))) return false;
  const value = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = value.startsWith("deployvera:") ? value.slice(11) : "";
  const expected = clonePassword(uploadId);
  return /^[a-f0-9]{64}$/.test(password) && crypto.timingSafeEqual(Buffer.from(password), Buffer.from(expected));
}

export function cloneUrl(uploadId, env = process.env) {
  const base = cloneBase(env);
  if (!base) throw new ZipError("ZIP_UPLOAD_NOT_CONFIGURED", 503);
  const url = new URL(`/api/zip-source/git/${encodeURIComponent(uploadId)}`, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new ZipError("ZIP_UPLOAD_NOT_CONFIGURED", 503);
  url.username = "deployvera";
  url.password = clonePassword(uploadId);
  return url.toString();
}

// --- Git ------------------------------------------------------------------------------------------------------

// Ortam değişkenleri (veritabanı parolası, anahtarlar) git süreçlerine geçmez; yapılandırma/hook kullanılmaz.
const gitEnv = (home, extra = {}) => ({
  PATH: process.env.PATH, HOME: home, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...extra,
});
const git = (args, { cwd, home }) => execFileAsync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
  cwd, env: gitEnv(home), timeout: 120_000, maxBuffer: 8 * MIB,
});

async function directorySize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    total += entry.isDirectory() ? await directorySize(child) : (await stat(child)).size;
  }
  return total;
}

/** Açılmış dizini tek commit'li çıplak depoya çevirir. `.gitignore` yok sayılır (-f): yüklenen her dosya depoya girer. */
async function buildRepository(treeDir, repoDir, home) {
  await git(["init", "-q", "--template=", "-b", ZIP_BRANCH, treeDir], { cwd: home, home });
  // git, özel yol kurallarını (core.protectNTFS: `.git.`, `GIT~1` vb.) burada uygular; reddedilen yol 422 olur.
  await git(["-C", treeDir, "add", "-A", "-f"], { cwd: home, home }).catch(() => { throw new ZipError("ZIP_UNSAFE_PATH", 422); });
  await git(["-C", treeDir, "-c", "user.name=DeployVera", "-c", "user.email=zip@deployvera.invalid", "-c", "commit.gpgsign=false",
    "commit", "-q", "--no-verify", "-m", "Arşiv yüklemesi"], { cwd: home, home });
  await git(["clone", "-q", "--bare", "--no-hardlinks", "--template=", treeDir, repoDir], { cwd: home, home });
  await git(["-C", repoDir, "repack", "-a", "-d", "-q"], { cwd: home, home });
  const { stdout } = await git(["-C", repoDir, "rev-parse", "HEAD"], { cwd: home, home });
  return stdout.trim();
}

// --- Kök okuyucu (algılama ve risk taraması için) -------------------------------------------------------------

function parseTreeListing(output) {
  return output.split("\0").filter(Boolean).flatMap((line) => {
    const match = /^(\d{6}) (\w+) ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) return [];
    const [, mode, objectType, sha, size, name] = match;
    const type = mode === "120000" ? "symlink" : objectType === "blob" ? "file" : objectType === "tree" ? "dir" : "submodule";
    return [{ name, type, size: size === "-" ? null : Number(size), sha }];
  });
}

/** `{ sha, entries, readFile }`: sağlayıcı okuyucularıyla aynı sözleşme; yalnız depo kökü, en çok 1 MiB'lık dosyalar. */
export async function readRepositoryRootFromDir(repoDir, { home = path.dirname(repoDir) } = {}) {
  const sha = (await git(["-C", repoDir, "rev-parse", "HEAD"], { cwd: home, home })).stdout.trim();
  const listing = await execFileAsync("git", ["-C", repoDir, "ls-tree", "-z", "-l", sha], {
    env: gitEnv(home), timeout: 30_000, maxBuffer: 4 * MIB,
  });
  const items = parseTreeListing(listing.stdout);
  const entries = items.map(({ name, type, size }) => ({ name, type, size }));
  const readFile = async (name) => {
    const item = items.find((candidate) => candidate.name === name);
    if (!item || item.type !== "file") return null;
    if (item.size > MAX_BLOB_BYTES) return { type: "file", name, size: item.size, encoding: "none", content: null };
    const blob = await execFileAsync("git", ["-C", repoDir, "cat-file", "blob", item.sha], {
      env: gitEnv(home), timeout: 30_000, maxBuffer: MAX_BLOB_BYTES + 1024, encoding: "buffer",
    });
    return { type: "file", name, size: blob.stdout.length, encoding: "base64", content: blob.stdout.toString("base64"), sha: item.sha };
  };
  return { sha, entries, readFile };
}

async function scanForRisk(userId, repoDir) {
  const { inspectRepositoryRisk } = await import("./repository-risk-policy.js");
  const result = await inspectRepositoryRisk({ userId, sourceProvider: "ZIP", repoUrl: "zip://pending", branch: ZIP_BRANCH }, {
    readerFor: () => readRepositoryRootFromDir(repoDir),
  });
  const finding = result.finding;
  // Yalnız "warn" seviyesindeki kötüye kullanım sinyalleri yüklemeyi durdurmaz (derleme kapısındaki davranışla aynı).
  if (finding && !(finding.abuse && String(finding.level).toLowerCase() === "warn")) {
    throw Object.assign(new ZipError("DEPLOYMENT_POLICY_BLOCKED", 422), { rule: finding.code, detail: finding.message });
  }
}

// --- Yükleme ----------------------------------------------------------------------------------------------------

/** Veritabanı erişimi (testlerde değiştirilir). `pending`: kullanıcının bağlanmamış yüklemeleri; `stored`: tüm yüklemelerin disk boyutu. */
const databaseStore = {
  async paid(userId) {
    const [row] = await withUser(userId, (tx) => tx`SELECT EXISTS (SELECT 1 FROM services WHERE status IN ('ACTIVE', 'PROVISIONING') AND unit_price > 0 AND NOT is_trial) AS paid`);
    return row?.paid === true;
  },
  async usage(userId) {
    const [{ pending }] = await withUser(userId, (tx) => tx`SELECT count(*)::int AS pending FROM zip_uploads WHERE attached_at IS NULL`);
    const [{ stored }] = await sql`SELECT zip_uploads_stored_bytes() AS stored`;
    return { pending, stored: Number(stored) };
  },
  insert: (userId, row) => withUser(userId, (tx) => tx`
    INSERT INTO zip_uploads (id, user_id, commit_sha, upload_bytes, expanded_bytes, stored_bytes, file_count)
    VALUES (${row.id}, ${userId}, ${row.commitSha}, ${row.uploadBytes}, ${row.expandedBytes}, ${row.storedBytes}, ${row.fileCount})
  `),
};

async function assertCapacity(userId, env, store, tier) {
  const { pending, stored } = await store.usage(userId);
  if (pending >= maxPending(env, tier)) throw new ZipError("ZIP_UPLOAD_QUOTA", 429);
  if (stored >= maxTotalBytes(env)) throw new ZipError("ZIP_STORAGE_FULL", 503);
}

/** İlk baytlara bakarak biçimi seçer: gzip -> tar.gz, "ustar" -> tar; diğer her şey ZIP okuyucusuna gider (o reddeder). */
export const detectFormat = (archive) => (isGzip(archive) ? "tar.gz" : isTar(archive) ? "tar" : "zip");
const extractArchive = (archive, destination, limits, tempFile) =>
  detectFormat(archive) === "zip" ? extractZip(archive, destination, limits) : extractTar(archive, destination, limits, tempFile);

/**
 * Bellekteki arşivi (ZIP, tar, tar.gz) işler: güvenli aç -> tek commit'lik depo -> risk taraması -> kayıt. Başarısızlıkta diskte hiçbir şey kalmaz.
 * `paid`: plan kademesi (varsayılan ücretsiz = dar sınırlar, unutulursa güvenli tarafta kalır); index.js her istekte `hasPaidTier` ile verir.
 * Dönüş: { id, repoUrl, branch, fileCount, expandedBytes, uploadBytes }.
 */
export async function createUpload(userId, archive, { env = process.env, scan = scanForRisk, store = databaseStore, paid = false } = {}) {
  requireEnabled(env);
  const tier = { paid };
  const limits = zipUploadLimits(env, tier);
  if (archive.length > limits.maxArchiveBytes) throw new ZipError("ZIP_TOO_LARGE", 413);
  const id = crypto.randomUUID();
  const root = uploadRoot(env);
  const work = path.join(root, ".tmp", id);
  const finalDir = path.join(root, id);
  let installed = false;
  await mkdir(work, { recursive: true, mode: 0o700 });
  try {
    await assertCapacity(userId, env, store, tier);
    const { files, expandedBytes } = await extractArchive(archive, path.join(work, "tree"), limits, path.join(work, "tree.tar"));
    const repoDir = path.join(work, "repo.git");
    const commitSha = await buildRepository(path.join(work, "tree"), repoDir, work);
    await rm(path.join(work, "tree"), { recursive: true, force: true });
    await scan(userId, repoDir);
    const storedBytes = await directorySize(repoDir);
    await mkdir(finalDir, { mode: 0o700 });
    await rename(repoDir, path.join(finalDir, "repo.git"));
    installed = true;
    await store.insert(userId, { id, commitSha, uploadBytes: archive.length, expandedBytes, storedBytes, fileCount: files });
    return { id, repoUrl: repoUrlFor(id), branch: ZIP_BRANCH, fileCount: files, expandedBytes, uploadBytes: archive.length };
  } catch (error) {
    if (installed) await rm(finalDir, { recursive: true, force: true }).catch(() => {});
    if (error instanceof ZipError) throw error;
    // Ayrıntı (iç yol, git çıktısı) yalnız günlüğe; istemciye genel kod gider.
    console.error(`[zip-upload] işlenemedi: ${String(error?.code || error?.name || "ERROR").slice(0, 60)}`);
    throw new ZipError("ZIP_UPLOAD_FAILED", 500);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

// --- Sahiplik ve yaşam döngüsü ----------------------------------------------------------------------------------

export async function findUpload(userId, uploadId) {
  if (!UUID.test(String(uploadId || ""))) return null;
  const [row] = await withUser(userId, (tx) => tx`
    SELECT id, user_id, commit_sha, file_count, expanded_bytes, upload_bytes, attached_at, deployment_id, created_at
    FROM zip_uploads WHERE id = ${uploadId}
  `);
  return row ?? null;
}

/** Proje oluşturmadan önce: yükleme bu kullanıcının, bağlanmamış ve diskte mevcut olmalı. */
export async function requireUsableUpload(userId, repoUrl, { env = process.env } = {}) {
  requireEnabled(env);
  const id = parseRepoUrl(repoUrl);
  const upload = id ? await findUpload(userId, id) : null;
  if (!upload) throw new ZipError("ZIP_UPLOAD_NOT_FOUND", 404);
  if (upload.attached_at) throw new ZipError("ZIP_UPLOAD_USED", 409);
  if (!(await stat(repoDirFor(upload.id, env)).then((info) => info.isDirectory(), () => false))) throw new ZipError("ZIP_UPLOAD_NOT_FOUND", 404);
  return upload;
}

/** Projeyi oluşturan işlemde çağrılır: yükleme atomik olarak tek projeye bağlanır. */
export async function claimUpload(tx, userId, uploadId, deploymentId) {
  const rows = await tx`
    UPDATE zip_uploads SET attached_at = now(), deployment_id = ${deploymentId}
    WHERE id = ${uploadId} AND user_id = ${userId} AND attached_at IS NULL
    RETURNING id
  `;
  if (!rows.length) throw new ZipError("ZIP_UPLOAD_USED", 409);
}

/** Proje silinince depoyu hemen kaldırır (kayıt ve disk). En iyi çaba; süpürücü artığı temizler. */
export async function discardUpload(userId, repoUrl, { env = process.env } = {}) {
  const id = parseRepoUrl(repoUrl);
  if (!id) return;
  await withUser(userId, (tx) => tx`DELETE FROM zip_uploads WHERE id = ${id}`);
  await rm(path.join(uploadRoot(env), id), { recursive: true, force: true });
}

/** Algılama için sağlayıcı sözleşmesi (`repository-inspection.js`): sahiplik kontrolü sonrası kök okuma. */
async function ownedRoot(userId, repoUrl, env = process.env) {
  const id = parseRepoUrl(repoUrl);
  const upload = id ? await findUpload(userId, id) : null;
  if (!upload) throw new ZipError("ZIP_UPLOAD_NOT_FOUND", 404);
  return readRepositoryRootFromDir(repoDirFor(upload.id, env));
}

export const readRepositoryRoot = (userId, repoUrl) => ownedRoot(userId, repoUrl);

export async function readPackageManifest(userId, repoUrl) {
  const root = await ownedRoot(userId, repoUrl);
  const file = await root.readFile("package.json");
  if (!file || file.encoding !== "base64" || file.content.length > 180_000) return null;
  try { return JSON.parse(Buffer.from(file.content, "base64").toString("utf8")); }
  catch { throw new ZipError("ZIP_MANIFEST_INVALID", 422); }
}

// --- Süpürücü ---------------------------------------------------------------------------------------------------

/** Süresi dolan/yetim yüklemeleri ve yarım kalmış geçici dizinleri siler. Dönüş: silinen sayısı. */
export async function sweep({ env = process.env, now = Date.now() } = {}) {
  const root = uploadRoot(env);
  let removed = 0;
  const expired = await sql`SELECT upload_id FROM zip_uploads_expire(${ttlHours(env)})`;
  for (const { upload_id: id } of expired) {
    await rm(path.join(root, id), { recursive: true, force: true });
    removed += 1;
  }
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const olderThanAnHour = async (target) => now - (await stat(target)).mtimeMs > 3_600_000;
  const candidates = entries.filter((entry) => entry.isDirectory() && UUID.test(entry.name));
  const known = candidates.length
    ? new Set((await sql`SELECT upload_id FROM zip_uploads_known(${candidates.map((entry) => entry.name)}::uuid[])`).map((row) => row.upload_id))
    : new Set();
  for (const entry of candidates) {
    const dir = path.join(root, entry.name);
    if (!known.has(entry.name) && await olderThanAnHour(dir).catch(() => false)) { await rm(dir, { recursive: true, force: true }); removed += 1; }
  }
  for (const entry of await readdir(path.join(root, ".tmp"), { withFileTypes: true }).catch(() => [])) {
    const dir = path.join(root, ".tmp", entry.name);
    if (await olderThanAnHour(dir).catch(() => false)) { await rm(dir, { recursive: true, force: true }); removed += 1; }
  }
  return removed;
}

export function startSweeper({ env = process.env, intervalMs = 3_600_000 } = {}) {
  const run = () => sweep({ env }).catch((error) => console.warn(`[zip-upload] süpürücü başarısız: ${String(error?.code || error?.name || "ERROR").slice(0, 60)}`));
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  setTimeout(run, 60_000).unref?.();
  return timer;
}

// --- Smart HTTP (Coolify klonu) ---------------------------------------------------------------------------------

export const repositoryExists = (uploadId, env = process.env) =>
  UUID.test(uploadId) ? stat(repoDirFor(uploadId, env)).then((info) => info.isDirectory(), () => false) : Promise.resolve(false);

const pktLine = (text) => (text.length + 4).toString(16).padStart(4, "0") + text;

/**
 * `git upload-pack --stateless-rpc` sürecini başlatır. `advertise`: info/refs yanıtı; aksi hâlde istek gövdesi stdin'e yazılır.
 * Dönüş: { child, preamble } (preamble, v0 info/refs için servis başlığıdır).
 */
export function spawnUploadPack(uploadId, { advertise, protocol = "", env = process.env } = {}) {
  const v2 = /(?:^|:)version=2(?:$|:)/.test(protocol);
  const home = path.join(uploadRoot(env), uploadId);
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "upload-pack", "--stateless-rpc", "--timeout=120", ...(advertise ? ["--advertise-refs"] : []), repoDirFor(uploadId, env)], {
    env: gitEnv(home, v2 ? { GIT_PROTOCOL: "version=2" } : {}), stdio: ["pipe", "pipe", "ignore"],
  });
  return { child, preamble: advertise && !v2 ? `${pktLine("# service=git-upload-pack\n")}0000` : "" };
}

/**
 * Express işleyicisi (yönlendirme, hız sınırı ve `express.raw` index.js'te): kimlik -> depo var mı -> upload-pack akışı.
 * Yalnız `git-upload-pack` (info/refs GET, POST); yazma yok. Günlükte yalnız aşama, durum ve süre.
 */
export async function serveClone(req, res, { env = process.env, isOperationAllowed, realm = "DeployVera" } = {}) {
  const operation = req.params.operation.join("/");
  const uploadId = String(req.params.uploadId).toLowerCase();
  if (!UUID.test(uploadId) || !isOperationAllowed(req.method, operation, req.query.service)) return res.sendStatus(404);
  if (!req.get("Authorization")) return res.set("WWW-Authenticate", `Basic realm="${realm} Git"`).sendStatus(401);
  if (!validCloneAuthorization(req.get("Authorization"), uploadId)) return res.sendStatus(403);
  if (!(await repositoryExists(uploadId, env))) return res.sendStatus(404);
  const advertise = req.method === "GET";
  const startedAt = Date.now();
  const { child, preamble } = spawnUploadPack(uploadId, { advertise, protocol: req.get("Git-Protocol") || "", env });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 300_000);
  res.on("close", () => { clearTimeout(timeout); child.kill("SIGKILL"); });
  child.on("error", () => res.destroy());
  child.stdin.on("error", () => {});
  child.stdin.end(advertise || !Buffer.isBuffer(req.body) ? undefined : req.body);
  res.status(200).set({
    "Content-Type": advertise ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result", "Cache-Control": "no-store",
  });
  if (preamble) res.write(preamble);
  try { await pipeline(child.stdout, res); }
  catch { res.destroy(); }
  finally {
    clearTimeout(timeout);
    console.log(JSON.stringify({ evt: "zip_clone", phase: advertise ? "info_refs" : "upload_pack", status: res.statusCode, ms: Date.now() - startedAt }));
  }
  return undefined;
}

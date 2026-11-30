#!/usr/bin/env node
// Bağımlılık güvenlik kapısı. Üretim bağımlılıklarında izinsiz KRİTİK/YÜKSEK açık varsa çıkış kodu 1 (commit/build durur).
//   --mode=commit  git pre-commit kancası: revert (geri alma) commit'i hariçtir; geçen sonuç 6 saat önbelleğe alınır.
//   --mode=build   Docker build: önbellek ve istisna yok; kırmızıysa build durur, Coolify çalışan önceki sürümü olduğu gibi bırakır.
// npm denetim sunucusuna ulaşılamazsa ENGELLENMEZ (bilinmeyeni engellemek herkesi kilitler); bu yüksek sesle uyarılır.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditUnavailable, evaluate } from "./audit-gate-core.mjs";

const mode = (process.argv.find((a) => a.startsWith("--mode=")) ?? "--mode=commit").slice(7);
const root = process.cwd();
const CACHE_TTL_MS = 6 * 3600_000;
const AUDIT_ATTEMPTS = 3;

const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
const log = (line) => process.stderr.write(`${line}\n`);

/** `git revert` sürerken (ya da sürmüş commit'te) önceki sürüme dönmek her zaman serbesttir. */
function revertInProgress() {
  const res = git("rev-parse", "--git-path", "REVERT_HEAD");
  return res.status === 0 && existsSync(path.resolve(root, res.stdout.trim()));
}

/** Kök + doğrudan alt klasörlerdeki (ör. adminer/*, mcp) kilit dosyası olan her proje denetlenir. */
function projectDirs() {
  const dirs = [root];
  for (const parent of ["adminer", "mcp"]) {
    const base = path.join(root, parent);
    if (!existsSync(base)) continue;
    if (existsSync(path.join(base, "package-lock.json"))) dirs.push(base);
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const dir = path.join(base, entry.name);
      if (entry.isDirectory() && entry.name !== "node_modules" && existsSync(path.join(dir, "package-lock.json"))) dirs.push(dir);
    }
  }
  return dirs.filter((dir) => existsSync(path.join(dir, "package-lock.json")));
}

function runAudit(cwd) {
  for (let attempt = 1; attempt <= AUDIT_ATTEMPTS; attempt += 1) {
    const res = spawnSync("npm", ["audit", "--omit=dev", "--json"], { cwd, encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    try {
      const audit = JSON.parse(res.stdout);
      if (!auditUnavailable(audit)) return audit;
    } catch { /* ulaşılamadı: yeniden dene */ }
    if (attempt < AUDIT_ATTEMPTS) spawnSync("sleep", ["3"]);
  }
  return null;
}

function readAllowlist() {
  const file = path.join(root, "security", "audit-allowlist.json");
  if (!existsSync(file)) return { entries: [] };
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) {
    log(`✖ security/audit-allowlist.json okunamadı (${error.message}); izin listesi yok sayıldı.`);
    return { entries: [] };
  }
}

const hashOf = (files) => createHash("sha256").update(files.map((f) => (existsSync(f) ? readFileSync(f) : "")).join("\0")).digest("hex");
const cacheFile = path.join(tmpdir(), `deployvera-audit-gate-${createHash("sha1").update(root).digest("hex").slice(0, 12)}.json`);

if (mode === "commit" && revertInProgress()) {
  log("↩ Geri alma (git revert) commit'i: bağımlılık kapısı bu commit için uygulanmaz.");
  process.exit(0);
}

const dirs = projectDirs();
const allowlistFile = path.join(root, "security", "audit-allowlist.json");
const key = hashOf([...dirs.map((d) => path.join(d, "package-lock.json")), ...dirs.map((d) => path.join(d, "package.json")), allowlistFile]);
if (mode === "commit" && existsSync(cacheFile)) {
  try {
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (cached.key === key && Date.now() - cached.at < CACHE_TTL_MS) process.exit(0);
  } catch { /* önbellek bozuksa denetle */ }
}

const allowlist = readAllowlist();
const blocking = [];
const allowed = [];
let informational = 0;
let unreachable = 0;
for (const dir of dirs) {
  const audit = runAudit(dir);
  const where = path.relative(root, dir) || ".";
  if (!audit) { unreachable += 1; log(`⚠ ${where}: npm denetim sunucusuna ulaşılamadı; bu proje için karar verilemedi.`); continue; }
  const result = evaluate(audit, allowlist);
  for (const problem of result.allowlistProblems) log(`⚠ izin listesi: ${problem}`);
  blocking.push(...result.blocking.map((a) => ({ ...a, where })));
  allowed.push(...result.allowed.map((a) => ({ ...a, where })));
  informational += result.informational.length;
}

for (const a of allowed) log(`• izinli (${a.expires}): ${a.package} ${a.id} — ${a.reason}`);
if (blocking.length) {
  log(`\n✖ BAĞIMLILIK GÜVENLİK KAPISI: ${blocking.length} izinsiz kritik/yüksek açık var; ${mode === "build" ? "build" : "commit"} durduruldu.\n`);
  for (const a of blocking) {
    log(`  [${a.severity.toUpperCase()}] ${a.package} (${a.where}) ${a.id}${a.expiredAllowance ? "  — izin süresi dolmuş" : ""}\n    ${a.title}\n    ${a.url}`);
  }
  log("\n  Çözüm: `npm audit fix` ya da paketi güncelle; düzeltme yoksa gerekçe + bitiş tarihiyle security/audit-allowlist.json'a ekle.");
  log("  Önceki sürüme dönmek için `git revert` (ya da Coolify'da Rollback) kullan; geri alma bu kapıya takılmaz.\n");
  process.exit(1);
}

if (informational) log(`ℹ ${informational} orta/düşük açık engellemez (npm audit --omit=dev ile bak).`);
if (unreachable) log("⚠ Denetim sunucusu yanıt vermediği için sonuç eksik; engellenmedi. Bağlantı gelince yeniden çalıştır: npm run security:audit");
else if (mode === "commit") writeFileSync(cacheFile, JSON.stringify({ key, at: Date.now() }));
log(`✓ Bağımlılık güvenlik kapısı geçti (${dirs.length} proje).`);

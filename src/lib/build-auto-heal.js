// Kendi kendine onarım: derleme kod dışı, bilinen bir nedenle (ör. npm kilit dosyası uyumsuzluğu) düştüğünde
// aynı projeyi bir kez kendiliğinden yeniden derler. Düzeltmeyi ön kontrol uygular (build-preflight-gate.js,
// evaluateLearnedFixes) ve panelde "Otomatik düzeltildi" olarak gösterir; burada yalnız karar ve tetik var.
// Döngü koruması: proje + neden başına 7 günde bir deneme (Redis NX).

import { evaluateLearnedFixes } from "./build-preflight.js";

const HEAL_TTL_SECONDS = 7 * 24 * 60 * 60;
export const autoHealKey = (uuid, code) => `build-autoheal:${uuid}:${code}`;

function logText(logs) {
  let entries = logs;
  if (typeof logs === "string") { try { entries = JSON.parse(logs); } catch { /* düz metin */ } }
  return Array.isArray(entries) ? entries.map((entry) => entry?.output || "").join("\n") : String(logs || "");
}

async function defaultDeps() {
  const coolify = await import("./coolify.js");
  const { default: redis } = await import("../config/redis.js");
  return {
    getApplication: coolify.getApplication,
    latestFinishedBuild: async (uuid) => {
      const raw = await coolify.listApplicationDeployments(uuid, { skip: 0, take: 5 });
      const list = (Array.isArray(raw) ? raw : raw?.deployments ?? []).filter((build) => !["queued", "in_progress", "running"].includes(String(build.status).toLowerCase()));
      return list.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0] ?? null;
    },
    buildLogs: async (buildUuid) => (await coolify.getDeployment(buildUuid))?.logs,
    settings: coolify.applicationBuildSettings,
    claim: async (key) => (await redis.set(key, "1", { NX: true, EX: HEAL_TTL_SECONDS })) === "OK",
    redeploy: (uuid) => coolify.triggerDeploy(uuid, { source: "MANUAL" }),
    // Derleme zamanı değişkeni: Coolify aynı commit'i yeniden derler, yamalı imajı yeniden kullanmaz.
    setBuildEnv: (uuid, key, value) => coolify.setEnv(uuid, key, value, { is_buildtime: true, is_runtime: false, is_literal: true }),
    logger: console,
  };
}

/**
 * runtime=true: yayındaki (başarılı) derlemenin imajı sonradan çöktü/sağlıksız. Yalnız o imaja bağımlılık güvenlik yaması
 * uygulanmışsa (fail-open) yama kapatılıp yeniden derlenir; diğer öğrenilmiş düzeltmeler derleme hatasına özeldir.
 *
 * Onarım gerekiyorsa yeniden derlemeyi başlatır (beklemeden) ve true döner; çağıran o zaman hata e-postasını göndermez.
 * Hiçbir hata dışarı sızmaz: belirsizlikte false (normal hata akışı sürer).
 */
export async function startAutoHeal(uuid, { deps = null, runtime = false } = {}) {
  if (!uuid) return false;
  const io = deps ?? await defaultDeps();
  try {
    const latest = await io.latestFinishedBuild(uuid);
    const failed = ["failed", "error"].includes(String(latest?.status).toLowerCase());
    if (!latest || (!failed && !(runtime && String(latest.status).toLowerCase() === "finished"))) return false;
    const application = await io.getApplication(uuid);
    const settings = { ...io.settings(application), installCommand: application?.install_command || "" };
    // Ön kontrol yalnız başarısız derlemeden öğrenir; çalışma anı arızasında yamayı burada kapatırız (ikisi de aynı değeri yazar).
    if (fix.fix?.field === "dependencyPatch") await io.setBuildEnv(uuid, "DEPLOYVERA_DEPENDENCY_PATCH", "0");
    io.logger.log(`[auto-heal] ${String(uuid).slice(0, 8)}: ${fix.code} → yeniden derleme`);
    void Promise.resolve().then(() => io.redeploy(uuid)).catch((error) => io.logger.warn(`[auto-heal] yeniden derleme başlatılamadı: ${String(uuid).slice(0, 8)} ${error?.code ?? error?.message ?? error}`));
    return true;
  } catch (error) {
    io.logger.warn(`[auto-heal] atlandı: ${String(uuid).slice(0, 8)} ${error?.code ?? error?.message ?? error}`);
    return false;
  }
}

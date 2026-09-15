import { buildTrigger } from "./build-trigger.js";
import { buildTriggerSources } from "./build-trigger-store.js";
import crypto from "crypto";
import { withUser } from "./db-context.js";
import { findService, listDeployments } from "./services.js";
import * as coolify from "./coolify.js";
import * as github from "./github.js";
import { sanitizeBuildLog } from "./build-log-sanitizer.js";
import redisClient from "../config/redis.js";
import sql from "../config/db.js";
import {
  CustomDomainError,
  customDomainUrls,
  normalizeCustomDomain,
  verifyCustomDomainDns,
} from "./custom-domains.js";

/**
 * Dağıtım sağlama: müşterinin git deposundan çalışan bir konteynere.
 *
 * Akış bilinçli olarak "önce bizde kayıt, sonra Coolify" değil, tersi:
 * Coolify'da uygulama oluşturulur, dönen kimlikle bizim satır yazılır.
 * Tersini yapsaydık Coolify çağrısı patladığında bizde karşılığı olmayan
 * bir dağıtım satırı kalırdı; bu sırada ise en kötü ihtimalle Coolify'da
 * sahipsiz bir uygulama kalır ve onu temizlemek mümkün (aşağıda yapılıyor).
 */

// Kullanıcının sağladığı Compose dosyası host network, privileged veya host
// bind mount tanımlayabilir. Bu çok kiracılı düğümde güvenli bir sınır değil;
const STATIC_BUILD_PACKS = new Set(["nixpacks", "railpack"]);
const BUILD_SLOT_TTL_SECONDS = 2 * 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const buildSlotKey = (userId) => `deploy:build-slot:${userId}`;

async function acquireBuildSlot(userId, deploymentId) {
  let acquired;
  try {
    acquired = await redisClient.set(buildSlotKey(userId), String(deploymentId), {
      NX: true,
      EX: BUILD_SLOT_TTL_SECONDS,
    });
  } catch (error) {
    console.error("[deploy] build kilidi alınamadı:", error);
    throw new DeployError(
      "BUILD_GUARD_UNAVAILABLE",
      "Dağıtım güvenlik denetimi şu anda kullanılamıyor; lütfen tekrar deneyin",
    );
  }

  if (acquired !== "OK") {
    throw new DeployError(
      "BUILD_IN_PROGRESS",
      "Hesabınızda başka bir derleme sürüyor; tamamlanınca tekrar deneyin",
    );
  }
}

async function releaseBuildSlot(userId, deploymentId) {
  const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end
    return 0
  `;
  await redisClient.eval(script, {
    keys: [buildSlotKey(userId)],
    arguments: [String(deploymentId)],
  }).catch((error) => console.warn(`[deploy] build kilidi bırakılamadı: ${error.message}`));
}

export class DeployError extends Error {
    super(message);
    this.code = code;
  }
}

/**
 * Depo adresi Coolify üzerinden `git clone`'a gidiyor. Çok kiracılı mevcut
 * vermek Coolify worker'ını iç ağa karşı SSRF/port tarama aracına çevirirdi.
 */
export function normalizeRepoUrl(input) {

  if (
  ) {
  }

}

/** DNS etiketi olarak güvenli, çakışmayan bir ad üretir. */
export function buildSlug(name) {
  const base =
    String(name || "app")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "app";

  // Rastgele son ek: aynı adı iki müşteri de kullanabilsin ve adres
  // tahmin edilemesin.
  return `${base}-${crypto.randomBytes(3).toString("hex")}`;
}

  const value = String(input || "/dist").trim();
  if (
    normalized.length > 200 ||
    normalized.includes("..") ||
  ) {
    throw new DeployError(
      "PUBLISH_DIRECTORY_INVALID",
    );
  }
  return normalized;
}


  }
}


}

  }

  }


  try {
  } catch (error) {
  }
}

}

    `;
    await tx`
    `;
  });
}

  await withUser(userId, (tx) => tx`
}

  }
}

  `);
}


  }
}

/**
 */

  await withUser(userId, (tx) => tx`
  `);

}


  try {
  } catch (error) {
    throw error;
  }

  try {
    }

  } catch (error) {
    throw error;
  }
}


    throw error;
  }
}



  }
    );
  }

      console.warn(`[deploy] durdurulamadı (${targets[index].id}): ${result.reason?.message}`);
    }
  });
  return results;
}

/**
 * Coolify'daki gerçek durumu okuyup bizim kaydı günceller.
 *
 * Yalnızca uygulama durumuna bakmak yetmiyor ve bu bir tuzak: Coolify'da
 * "start" çağrısı konteyneri başlatmakla kalmıyor, tam bir dağıtım kuyruğa
 * alıyor ("Deployment request queued"). O dağıtım sürerken uygulama hâlâ
 * `exited` görünüyor. Sadece ona bakan bir eşleme, işlem daha başlamadan
 * "durduruldu" der; panel de geçiş hali kalmadı sanıp yoklamayı bırakır ve
 * konteyner ayağa kalksa bile ekran güncellenmez.
 *
 * Bu yüzden önce son DAĞITIM kaydına bakıyoruz (sırada/sürüyor/bitti),
 * uygulama durumunu ancak dağıtım bittiğinde belirleyici sayıyoruz.
 */
export async function syncStatus(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  const isService = deployment.coolify_resource_kind === "SERVICE";
  const [app, builds] = await Promise.all([
    coolify.getResource(deployment.coolify_resource_kind, deployment.coolify_app_uuid),
    isService
      ? Promise.resolve([])
  ]);

  if (!isService) {
  }

  const list = Array.isArray(builds) ? builds : (builds?.deployments ?? []);
  // Liste en yeniden eskiye geliyor.
  const latest = list[0];
  const build = String(latest?.status || "").toLowerCase();

  if (build === "in_progress" || build === "running") {
  }
    });
  }

  // Dağıtım bitti; artık konteynerin kendi durumu belirleyici.
    await releaseBuildSlot(userId, deploymentId);
      UPDATE deployment_events SET status = 'FINISHED', finished_at = NOW()
      WHERE id = (
        SELECT id FROM deployment_events
        WHERE deployment_id = ${deploymentId} AND status = 'QUEUED'
        ORDER BY created_at DESC LIMIT 1
      )
    `);
  }
  return findDeployment(userId, deploymentId);
}

const MAX_PARALLEL_SYNC = 5;

      syncStatus(userId, row.id).catch((error) => {
        console.warn(`[deploy] ${row.id} senkronize edilemedi: ${error.message}`);
      }),
  return listDeployments(userId);
}

  // Coolify'ı ani paralel isteklerle boğmamak için kullanıcıları sırayla işleriz.
  for (const owner of owners) {
      console.warn(`[deploy] arka plan senkronizasyonu başarısız (${owner.user_id}): ${error.message}`);
    });
  }
  return owners.length;
}

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

      throw new DeployError(
        "RESOURCE_DELETE_FAILED",
        "Kaynaklar kaldırılamadı. Dağıtımları kontrol edip tekrar deneyin.",
      );
    }

}

export async function logs(userId, deploymentId, lines = 200) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
}

// ----------------------------------------------------------- derlemeler ---

/**
 * Coolify'ın derleme kaydını panelin anlayacağı biçime indirger.
 *
 * sunucudan saniye başı veri çekmenin anlamı yok.
 */
function toBuild(raw, { withLog = false, source } = {}) {

  return {
    id: raw.deployment_uuid,
    commit: raw.commit ? String(raw.commit).slice(0, 7) : null,
    commitMessage: raw.commit_message ?? null,
    startedAt: startedAt?.toISOString() ?? null,
    finishedAt: finishedAt?.toISOString() ?? null,
    durationSeconds:
    /** Elle mi tetiklendi yoksa git push mu — panelde ayırt edilebilsin. */
    trigger: buildTrigger(raw, source),
    forceRebuild: Boolean(raw.force_rebuild),
    ...(withLog ? { log: cleanBuildLog(raw.logs) } : {}),
  };
}

/**
 * Derleme kaydı Coolify'da JSON dizisi olarak duruyor: her satır bir
 * `{ output, type, timestamp }` nesnesi. Panelde okunabilir düz metne
 * çeviriyoruz; ayrıştırılamıyorsa ham metin olduğu gibi geçiyor.
 */
function cleanBuildLog(raw) {
  if (!raw) return "";

  let lines;
  try {
    const parsed = JSON.parse(raw);
    lines = Array.isArray(parsed) ? parsed.map((entry) => entry.output ?? "") : [String(raw)];
  } catch {
    lines = [String(raw)];
  }

  return sanitizeBuildLog(lines
    .join("\n")
    // Coolify ANSI kaçışlarını yarım temizliyor; kalan öksüz parçalar
    // (bkz. coolify.js) burada da düşürülüyor.
    .replace(/\[?\d*(?:;\d+){2,}m/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim());
}

/** Bir dağıtımın derleme geçmişi. Kayıt metinleri listede taşınmıyor. */
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  if (deployment.coolify_resource_kind === "SERVICE") {
    const events = await withUser(userId, (tx) => tx`
      SELECT * FROM deployment_events
      WHERE deployment_id = ${deploymentId}
    `);
    return events.map((event) => ({
      id: `event:${event.id}`,
      status: event.status === "FAILED" ? "failed" : event.status === "QUEUED" ? "queued" : "finished",
      commit: null,
      commitMessage: event.action,
      startedAt: event.created_at?.toISOString?.() ?? event.created_at,
      finishedAt: event.finished_at?.toISOString?.() ?? event.finished_at,
      durationSeconds: event.finished_at
        ? Math.max(0, Math.round((new Date(event.finished_at) - new Date(event.created_at)) / 1000))
        : null,
      trigger: "MANUAL",
      forceRebuild: false,
    }));
  }
  const list = Array.isArray(raw) ? raw : (raw?.deployments ?? []);
  const sources = await buildTriggerSources(deployment.coolify_app_uuid, list.map((entry) => entry.deployment_uuid));
}

/** Tek derlemenin kaydı. */
export async function getBuild(userId, deploymentId, buildId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  if (deployment.coolify_resource_kind === "SERVICE") {
    const eventId = String(buildId).startsWith("event:") ? String(buildId).slice(6) : "";
    // Biçimi bozuk bir kimlik veritabanına gitmeden reddedilir; aksi hâlde
    // `uuid` sütununa geçersiz bir metin geçince Postgres tip hatası fırlatır
    // ve bu, 404 yerine 500 olarak dışarı sızar.
    if (!UUID.test(eventId)) {
      throw new DeployError("BUILD_NOT_FOUND", "İşlem kaydı bulunamadı");
    }
    const [event] = await withUser(userId, (tx) => tx`
      SELECT * FROM deployment_events
      WHERE id = ${eventId} AND deployment_id = ${deploymentId}
    `);
    if (!event) throw new DeployError("BUILD_NOT_FOUND", "İşlem kaydı bulunamadı");
  }


    throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  }

  const sources = await buildTriggerSources(deployment.coolify_app_uuid, [buildId]);
  return toBuild(raw, { withLog: true, source: sources.get(buildId) });
}

// ------------------------------------------------------- ortam değişkeni ---

/**
 * Ortam değişkenleri Coolify'da tutuluyor, bizim veritabanımızda değil.
 *
 * Bilinçli bir tercih: bunlar veritabanı parolası, API anahtarı gibi
 * sırlar. İki yerde birden tutmak, sızma yüzeyini ikiye katlamak demek.
 * Konteyneri ayağa kaldıran taraf zaten Coolify; sırrın orada durması
 * yeterli. Biz yalnızca hangi dağıtıma ait olduğunu biliyoruz.
 */

/** Değişken adı kabuk ortamına gireceği için biçimi sınırlı. */
const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/i;

export async function listEnv(userId, deploymentId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  const all = await coolify.listResourceEnvs(
    deployment.coolify_resource_kind,
    deployment.coolify_app_uuid,
  );
  if (!Array.isArray(all)) return [];

  // Coolify her değişkeni iki kez döndürüyor: biri normal, biri önizleme
  // (pull request) ortamı için. Panelde önizleme kavramı yok, tekrar
  // göstermek kafa karıştırır.
  return all
      uuid,
      key,
      value,
      is_literal,
      is_multiline,
    }));
}

  if (!ENV_KEY.test(String(key || ""))) {
    throw new DeployError(
      "ENV_KEY_INVALID",
      "Değişken adı harf ya da alt çizgiyle başlamalı; harf, rakam ve alt çizgi içerebilir",
    );
  }

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

}

export async function removeEnvVar(userId, deploymentId, envUuid) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  try {
    return await coolify.deleteResourceEnv(
      deployment.coolify_resource_kind,
      deployment.coolify_app_uuid,
      envUuid,
    );
  } catch (error) {
    // Olmayan değişkeni silmek altyapı arızası değil. Ham CoolifyError
    // bırakılırsa panel "altyapıya ulaşılamıyor" diye korkutucu bir mesaj
    // gösteriyordu.
    if (error.status === 404) {
      throw new DeployError("ENV_NOT_FOUND", "Ortam değişkeni bulunamadı");
    }
    throw error;
  }
}

/**
 * Birden çok değişkeni tek çağrıda yazar (`.env` yükleme).
 *
 * Geçersiz adlar sessizce atlanmıyor, geri bildiriliyor: kullanıcı hangi
 * satırın işlenmediğini bilmeli. Bir değişken yazılamazsa diğerleri
 * durmuyor — yarısı geçmiş bir dosyayı baştan yüklemek zorunda kalmasın.
 */
export async function setEnvBulk(userId, deploymentId, vars) {
  if (!Array.isArray(vars) || vars.length === 0) {
    throw new DeployError("ENV_EMPTY", "Yazılacak değişken yok");
  }
  if (vars.length > 200) {
    throw new DeployError("ENV_TOO_MANY", "Tek seferde en fazla 200 değişken yüklenebilir");
  }

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  const saved = [];
  const skipped = [];

  for (const entry of vars) {
    const key = String(entry?.key ?? "").trim();
    if (!ENV_KEY.test(key)) {
      skipped.push({ key: key.slice(0, 64), reason: "INVALID_KEY" });
      continue;
    }

    try {
      // Değer sır olabilir; hata mesajına bile konmuyor.
      await coolify.setResourceEnv(
        deployment.coolify_resource_kind,
        deployment.coolify_app_uuid,
        key,
        String(entry.value ?? ""),
      );
      saved.push(key);
    } catch (error) {
      console.warn(`[deploy] ${key} yazılamadı: ${error.message}`);
      skipped.push({ key, reason: "WRITE_FAILED" });
    }
  }

}

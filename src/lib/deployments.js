import crypto from "crypto";
import { withUser } from "./db-context.js";
import { findService, listDeployments } from "./services.js";
import * as coolify from "./coolify.js";
import * as github from "./github.js";

/**
 * Dağıtım sağlama: müşterinin git deposundan çalışan bir konteynere.
 *
 * Akış bilinçli olarak "önce bizde kayıt, sonra Coolify" değil, tersi:
 * Coolify'da uygulama oluşturulur, dönen kimlikle bizim satır yazılır.
 * Tersini yapsaydık Coolify çağrısı patladığında bizde karşılığı olmayan
 * bir dağıtım satırı kalırdı; bu sırada ise en kötü ihtimalle Coolify'da
 * sahipsiz bir uygulama kalır ve onu temizlemek mümkün (aşağıda yapılıyor).
 */


export class DeployError extends Error {
    super(message);
    this.code = code;
  }
}

/**
 */
export function normalizeRepoUrl(input) {

  }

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

    throw new DeployError(
    );
  }
}


  const project = await coolify.createProject(
    `deployvera-${service.id.slice(0, 8)}`,
    `DeployVera hizmeti ${service.id}`,
  );
  const uuid = project?.uuid;

  await withUser(userId, (tx) => tx`
    WHERE id = ${service.id}
  `);

}

  const service = await findService(userId, serviceId);
  if (!service) throw new DeployError("SERVICE_NOT_FOUND", "Hizmet bulunamadı");
  if (service.plan_kind !== "CONTAINER") {
    throw new DeployError("PLAN_NOT_DEPLOYABLE", "Bu paket konteyner dağıtımını desteklemiyor");
  }
    throw new DeployError("SERVICE_INACTIVE", "Hizmet etkin değil");
  }

  if (githubSource) {
    if (!coolify.isGitHubConfigured()) {
      throw new DeployError("GITHUB_NOT_CONFIGURED", "Coolify GitHub App kaynağı yapılandırılmamış");
    }
    try {
      const repository = await github.assertRepositoryAccess(userId, repoUrl);
    } catch (error) {
      if (error instanceof DeployError) throw error;
      throw error;
    }
  }






  }
}


  }
}

/**
 */
    }
  });
}

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
  }

    });



}

  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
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

  return {
    id: raw.deployment_uuid,
    commit: raw.commit ? String(raw.commit).slice(0, 7) : null,
    commitMessage: raw.commit_message ?? null,
    startedAt: startedAt?.toISOString() ?? null,
    finishedAt: finishedAt?.toISOString() ?? null,
    durationSeconds:
    /** Elle mi tetiklendi yoksa git push mu — panelde ayırt edilebilsin. */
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

    .join("\n")
    // Coolify ANSI kaçışlarını yarım temizliyor; kalan öksüz parçalar
    // (bkz. coolify.js) burada da düşürülüyor.
    .replace(/\[?\d*(?:;\d+){2,}m/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
}

/** Bir dağıtımın derleme geçmişi. Kayıt metinleri listede taşınmıyor. */
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");

  const list = Array.isArray(raw) ? raw : (raw?.deployments ?? []);
}

/** Tek derlemenin kaydı. */
export async function getBuild(userId, deploymentId, buildId) {
  const deployment = await findDeployment(userId, deploymentId);
  if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");


    throw new DeployError("BUILD_NOT_FOUND", "Derleme bulunamadı");
  }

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
      saved.push(key);
    } catch (error) {
      console.warn(`[deploy] ${key} yazılamadı: ${error.message}`);
      skipped.push({ key, reason: "WRITE_FAILED" });
    }
  }

}

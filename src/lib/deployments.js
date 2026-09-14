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

/**
 * Yönetici elle geçişi: bir dağıtımı COOLIFY <-> ENGINE arasında çevirir (POST /admin/deployments/:id/runtime).
 *
 * ENGINE'e geçiş: hazırlık denetimi (engelleyici listesi) -> motorda iş yükü oluştur/yamala (replicas 0, hosts BOŞ) ->
 * Coolify'daki ortam değişkenlerini motora tohumla (PUT, değerler yalnız bellekte, loglanmaz) -> bayrağı çevir.
 * Coolify uygulamasına DOKUNULMAZ ve trafik TAŞINMAZ; trafik geçişi (hosts + ön proxy rotası) ayrı sonraki adımdır (bkz. runtime.js).
 * COOLIFY'a dönüş yalnız bayrağı çevirir (motordaki iş yükü replicas 0 olarak kalır; yeniden geçişte yamalanır).
 * Her adımda hata olursa bayrak çevrilmez; yarım kalan iş yükü bir sonraki denemede PATCH ile eşitlenir (idempotent).
 */
import {
} from "./engine-runtime.js";
import { engineGitSource } from "./git-read-token.js";

export class RuntimeSwitchError extends Error {
    super(message);
    this.name = "RuntimeSwitchError";
    this.code = code;
    this.status = status;
    if (blockers) this.blockers = blockers;
  }
}

/**
 * `ctx` bağlamını yöneticinin okuduğu Coolify uygulama kaydından kurar; trafik (hosts) bilerek yok.
 */
  const source = await engineGitSource(deployment);
  const body = workloadBody(deployment, {
    buildPack: app?.build_pack ?? deployment.build_pack,
    baseDirectory: app?.base_directory,
    dockerfileLocation: app?.dockerfile_location,
    healthPath: app?.health_check_enabled && app?.health_check_path ? app.health_check_path : "/",
    buildLimits: buildLimitsForService({ plan_id: deployment.plan_id }),
  });
  try {
    await client.createWorkload(body);
  } catch (error) {
    if (error?.status !== 409) throw error;
  }
  const { vars, skipped } = envForEngine(envs);
  return { workloadId: body.id, envSkipped: skipped };
}

/**
 */
  if (!deps.enabled()) throw new RuntimeSwitchError("RUNTIME_SWITCH_DISABLED", "Motor çalışma zamanı kapalı (ENGINE_RUNTIME_ENABLED)", { status: 409 });
  if (!["ENGINE", "COOLIFY"].includes(runtime)) throw new RuntimeSwitchError("RUNTIME_INVALID", "runtime ENGINE ya da COOLIFY olmalı", { status: 400 });
  const deployment = await deps.findDeployment(ownerId, deploymentId);
  if (!deployment) throw new RuntimeSwitchError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı", { status: 404 });
  if (typeof confirm !== "string" || confirm !== deployment.name) {
    throw new RuntimeSwitchError("CONFIRM_MISMATCH", "confirm dağıtım adıyla birebir aynı olmalı", { status: 400 });
  }
  if (deployment.runtime === runtime) return { runtime, workloadId: deployment.engine_workload_id ?? null, changed: false, envSkipped: [] };
  if (runtime === "COOLIFY") {
    await deps.setRuntime(ownerId, deploymentId, "COOLIFY", null);
    return { runtime, workloadId: deployment.engine_workload_id ?? null, changed: true, envSkipped: [] };
  }
  // Kimlik iş yükü kurulmadan ÖNCE yazılır: kurulum yarıda kalırsa da silme yolu motordaki iş yükünü bulur.
  await deps.setRuntime(ownerId, deploymentId, "COOLIFY", workloadIdFor(deployment.id));
  await deps.setRuntime(ownerId, deploymentId, "ENGINE", workloadId);
  // Şeffaf IP isteyen proje motorda header kipine düştüyse yönetici yanıtta görür.
  const clientIpHeaderOnly = deployment.client_ip_mode === "TRANSPARENT" && engineClientIpMode(deployment.client_ip_mode) === "header";
}

/** Üretim bağımlılıkları (index.js ve deployments.js tarafından kullanılır). */
  enabled: () => engineRuntimeEnabled(),
  client: () => createEngineClient(),
});
export { workloadIdFor, EngineRuntimeError };

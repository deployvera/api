// Tek konteynerli uygulamalara kalıcı depolama (Docker named volume).
// Durum Coolify'dadır (persistent_storages); veritabanı şeması yoktur. Disk kotası host tarafında
// aynı XFS cihazındaki yazılabilir volume'ları da kapsar (service-disk-pool-reconciler.sh).
// Volume bir sonraki dağıtımda bağlanır; bu yüzden `needsRedeploy` döner.

import { isEngine, listStorages, replaceEngineStorage } from "./runtime.js";

export const STORAGE_NAME = "dv-data";
export const DEFAULT_MOUNT_PATH = "/app/data";
const MAX_PATH_LENGTH = 128;
// Sistem dizinleri ve uygulamanın kendisi: üzerine volume bağlamak çalışmayan imaj üretir.
const FORBIDDEN_ROOTS = ["bin", "boot", "dev", "etc", "lib", "lib32", "lib64", "proc", "root", "run", "sbin", "sys", "usr", "var/run", "var/lib/docker"];
const FORBIDDEN_EXACT = new Set(["/", "/app", "/workspace", "/home", "/var", "/var/lib", "/opt", "/srv", "/tmp"]);

const ERRORS = Object.freeze({
  STORAGE_PATH_INVALID: "Yol / ile başlayan, harf, rakam, nokta, tire, alt çizgi ve / içeren bir dizin olmalı (ör. /app/data)",
  STORAGE_PATH_FORBIDDEN: "Bu dizin sistem veya uygulama dizinidir; örneğin /app/data gibi bir alt dizin seçin",
  STORAGE_FIELDS_INVALID: "Yalnız mountPath alanı gönderilebilir",
  STORAGE_UNSUPPORTED: "Bu kaynak türünde (Compose, veritabanı, bağlı kaynak) kalıcı depolama eklenemiyor",
  STORAGE_UNAVAILABLE: "Kalıcı depolama henüz kullanıma açılmadı",
  STORAGE_CONFIRM_REQUIRED: "Depolamayı kaldırmak içindeki dosyaları siler; confirm: true gönderin",
});

/** Kök kullanıcının sağladığı yolu doğrular; geçerliyse normalize eder, değilse {error} döner. */
export function parseMountPath(value) {
  if (typeof value !== "string") return { error: "STORAGE_PATH_INVALID" };
  const path = value.trim().replace(/\/+$/, "");
  if (!path.startsWith("/") || path.length > MAX_PATH_LENGTH || !/^\/[A-Za-z0-9._\-/]*$/.test(path) || path.includes("//")) {
    return { error: path === "" ? "STORAGE_PATH_FORBIDDEN" : "STORAGE_PATH_INVALID" };
  }
  const parts = path.split("/").slice(1);
  if (parts.some(part => part === "." || part === ".." || part === "")) return { error: "STORAGE_PATH_INVALID" };
  const rel = parts.join("/");
  if (FORBIDDEN_EXACT.has(path) || FORBIDDEN_ROOTS.some(root => rel === root || rel.startsWith(`${root}/`))) {
    return { error: "STORAGE_PATH_FORBIDDEN" };
  }
  return { mountPath: path };
}

export function storageEnabled(env = process.env) {
  // Varsayılan KAPALI: host disk kotası volume'ları kapsamıyorsa (customer-disk-quota-reconciler) ücretsiz hesap diski doldurabilir.
  return String(env.DEPLOYMENT_STORAGE_ENABLED || "").toLowerCase() === "true";
}

export function makeDeploymentStorage({ findDeployment, assertOperable, coolify, DeployError, enabled = storageEnabled }) {
  const fail = code => new DeployError(code, ERRORS[code] || "Depolama isteği geçersiz");
  const requireDeployment = async (userId, deploymentId) => {
    const deployment = await findDeployment(userId, deploymentId);
    if (!deployment) throw new DeployError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı");
    return deployment;
  };
  const supported = deployment =>
    String(deployment.coolify_resource_kind || "APPLICATION") === "APPLICATION" &&
    Boolean(deployment.coolify_app_uuid) && deployment.build_pack !== "dockercompose" && deployment.adopted !== true;
  const managed = async deployment => {
    const list = isEngine(deployment) ? await listStorages(deployment) : (await coolify.listApplicationStorages(deployment.coolify_app_uuid))?.persistent_storages;
    return (list || []).filter(item => String(item.name || "").endsWith(STORAGE_NAME));
  };
  const view = (deployment, items, needsRedeploy = false) => ({
    available: enabled() && supported(deployment),
    defaultMountPath: DEFAULT_MOUNT_PATH,
    mountPath: items[0]?.mount_path || null,
    needsRedeploy,
  });

  return {
    async get(userId, deploymentId) {
      const deployment = await requireDeployment(userId, deploymentId);
      return view(deployment, supported(deployment) ? await managed(deployment) : []);
    },
    async set(userId, deploymentId, body) {
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "mountPath")) throw fail("STORAGE_FIELDS_INVALID");
      const parsed = parseMountPath(body.mountPath ?? DEFAULT_MOUNT_PATH);
      if (parsed.error) throw fail(parsed.error);
      if (!enabled()) throw fail("STORAGE_UNAVAILABLE");
      const deployment = await requireDeployment(userId, deploymentId);
      if (!supported(deployment)) throw fail("STORAGE_UNSUPPORTED");
      assertOperable(deployment);
      const items = await managed(deployment);
      if (items.length === 1 && items[0].mount_path === parsed.mountPath) return view(deployment, items);
      if (isEngine(deployment)) {
        await replaceEngineStorage(deployment, items[0]?.name ?? STORAGE_NAME, parsed.mountPath); // aynı ad = aynı dosyalar
        return view(deployment, await managed(deployment), true);
      }
      // Yolu değiştirmek eski volume'u bırakıp yenisini bağlar; aynı anda yalnız bir depolama olur.
      for (const item of items) await coolify.deleteApplicationStorage(deployment.coolify_app_uuid, item.uuid);
      await coolify.createApplicationStorage(deployment.coolify_app_uuid, { name: STORAGE_NAME, mountPath: parsed.mountPath });
      return view(deployment, await managed(deployment), true);
    },
    async remove(userId, deploymentId, body) {
      if (body?.confirm !== true) throw fail("STORAGE_CONFIRM_REQUIRED");
      const deployment = await requireDeployment(userId, deploymentId);
      if (!supported(deployment)) throw fail("STORAGE_UNSUPPORTED");
      assertOperable(deployment);
      const items = await managed(deployment);
      if (isEngine(deployment)) { if (items.length) await replaceEngineStorage(deployment, items[0].name, null); }
      else for (const item of items) await coolify.deleteApplicationStorage(deployment.coolify_app_uuid, item.uuid);
      return view(deployment, [], items.length > 0);
    },
  };
}

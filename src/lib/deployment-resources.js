/**
 * Derleme (build) sınırları: ücretsiz pakette bir derleme en çok 2 GB RAM ve 1 CPU çekirdeği kullanır;
 * ücretli paketler 8 GB'ı korur ve CPU tavanı alır (basic 3, standard 4, pro 6; PAID_BUILD_CPUS_JSON ile değişir).
 * Değerler uygulamanın DEPLOYVERA_BUILD_MEMORY / DEPLOYVERA_BUILD_CPUS değişkenlerine yazılır
 * (scripts/ops/fix-coolify-build-memory.py okur; yama yalnızca AŞAĞI çekebilir, 8g üstü kırpılır).
 */
export const FREE_PLAN_ID = "container-free";
export const BUILD_LIMIT_ENV_KEYS = Object.freeze(["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);
const BUILD_LIMIT_VALUE = { memory: /^[1-9][0-9]{0,5}[mg]$/i, cpus: /^[0-9]{1,2}(?:\.[0-9]{1,2})?$/ };

/** Ücretli paketlerin derleme CPU tavanı (çekirdek). Bilinmeyen/yeni paket sınırsız kalır (Coolify yaması varsayılanı). */
export const PAID_BUILD_CPUS_DEFAULT = Object.freeze({ "container-basic": "3", "container-standard": "4", "container-pro": "6" });

function paidBuildCpus(planId, env) {
  let table = PAID_BUILD_CPUS_DEFAULT;
  try {
    const parsed = JSON.parse(env.PAID_BUILD_CPUS_JSON || "null");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) table = { ...table, ...parsed };
  } catch { /* geçersiz JSON: varsayılanlar */ }
  const value = table[planId];
  return Object.hasOwn(table, planId) && BUILD_LIMIT_VALUE.cpus.test(String(value)) && Number(value) > 0 ? String(value) : null;
}

/**
 * `container-free`: 2g / 1 CPU. Ücretli bilinen paketler: yalnız CPU tavanı (bellek 8g yama varsayılanı, değişken yok).
 * Bilinmeyen paket: null (sınır yok). Fiyatı 0 olan ücretli/hediye hizmetler paket kimliğine göre sınırlanır.
 */
export function buildLimitsForService(service, env = process.env) {
  if (service?.plan_id !== FREE_PLAN_ID) {
    const cpus = paidBuildCpus(service?.plan_id, env);
    return cpus ? { memory: null, cpus } : null;
  }
  const memory = BUILD_LIMIT_VALUE.memory.test(env.FREE_BUILD_MEMORY || "") ? env.FREE_BUILD_MEMORY : "2g";
  const cpus = BUILD_LIMIT_VALUE.cpus.test(env.FREE_BUILD_CPUS || "") && Number(env.FREE_BUILD_CPUS) > 0 ? env.FREE_BUILD_CPUS : "1";
  return { memory, cpus };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function serviceCgroupParent(serviceId) {
  if (!UUID.test(String(serviceId || ""))) throw new TypeError("Invalid service id for cgroup");
  return `deployvera-dv${String(serviceId).replaceAll("-", "").toLowerCase()}.slice`;
}

const POOL_ATTACHED_STATES = ["READY", "ATTACHING", "ACTIVE", "ERROR"];
/** Hizmetin ortak kaynak havuzu (host'taki systemd slice); hizmet havuza alınmamışsa null. */
export const servicePoolSlice = (serviceId, poolState) => (POOL_ATTACHED_STATES.includes(poolState) ? serviceCgroupParent(serviceId) : null);

export function serviceResourcePoolActive(service, env = process.env) {
  if (env.SERVICE_RESOURCE_POOLS_ENABLED !== "true") return false;
  if (env.COOLIFY_CGROUP_PARENT_SUPPORTED !== "true") return false;
  if (service?.resource_pool_state !== "ACTIVE" || !service?.resource_pool_activated_at) return false;
  const cpu = Number(service.cpu_limit);
  const memory = Number(service.memory_mb);
  return Number(service.resource_pool_cpu_limit) === cpu &&
    Number(service.resource_pool_memory_mb) === memory &&
    Number.isFinite(cpu) && cpu > 0 && Number.isInteger(memory) && memory > 0;
}

export function serviceResourcePoolMutationsBlocked(service) {
  return ["READY", "ATTACHING", "ERROR"].includes(String(service?.resource_pool_state || "")) ||
    ["ATTACHING", "ERROR"].includes(String(service?.disk_pool_state || ""));
}

export function serviceDiskPoolActive(service, env = process.env) {
  if (env.SERVICE_DISK_POOLS_ENABLED !== "true") return false;
  if (service?.disk_pool_state !== "ACTIVE" || !service?.disk_pool_activated_at) return false;
  const disk = Number(service.disk_gb);
  return Number(service.disk_pool_disk_gb) === disk &&
    Number.isInteger(disk) && disk > 0;
}

/**
 * Hizmet CPU/RAM değerleri aggregate haktır. Host parent cgroup'u ACTIVE diye
 * doğrulanmadıkça her deployment eşit hard ceiling alır. ACTIVE durumda child
 * konteyner planın tamamına kadar burst edebilir; toplamı parent slice keser.
 * Disk host tarafından aynı hizmetin bütün writable/volume ağaçlarına ortak
 * XFS project quota ile ACTIVE yapılmışsa aynı biçimde burst eder; aksi hâlde
 * güvenli eşit paylaşım korunur.
 */
export function deploymentResourceShare(
  service,
  deploymentCount,
  { forcePool = false, forceDiskPool = false } = {},
) {
  const count = Math.max(1, Math.trunc(Number(deploymentCount) || 1));
  const divide = (value, precision = 0) => {
    if (value == null) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const factor = 10 ** precision;
    return Math.floor((numeric / count) * factor) / factor;
  };

  const pooled = forcePool || serviceResourcePoolActive(service);
  // Maintenance removes burst rights, never the parent assignment. Otherwise
  // the periodic share reconciler erases --cgroup-parent and recovery loops.
  const parentRequired = POOL_ATTACHED_STATES.includes(service.resource_pool_state);
  const attachParent = pooled || parentRequired;
  if (parentRequired && !forcePool && (process.env.SERVICE_RESOURCE_POOLS_ENABLED !== "true" ||
      process.env.COOLIFY_CGROUP_PARENT_SUPPORTED !== "true")) {
    throw new Error("RESOURCE_POOL_CONFIG_MISMATCH");
  }
  const diskPooled = forceDiskPool || serviceDiskPoolActive(service);
  const cpus = pooled ? Number(service.cpu_limit) : divide(service.cpu_limit, 2);
  const memoryMb = pooled ? Number(service.memory_mb) : divide(service.memory_mb);
  const diskGb = diskPooled ? Number(service.disk_gb) : divide(service.disk_gb);

  // Coolify/Docker cannot enforce a useful zero-sized allocation.  Refuse the
  // operation instead of silently creating an effectively unlimited workload.
  if (service.cpu_limit != null && (!cpus || cpus < 0.05)) {
    throw new Error("SERVICE_CPU_ALLOCATION_TOO_SMALL");
  }
  if (service.memory_mb != null && (!memoryMb || memoryMb < 64)) {
    throw new Error("SERVICE_MEMORY_ALLOCATION_TOO_SMALL");
  }
  if (service.disk_gb != null && (!diskGb || diskGb < 1)) {
    throw new Error("SERVICE_DISK_ALLOCATION_TOO_SMALL");
  }

  const buildLimits = buildLimitsForService(service);
  return {
    cpus,
    memoryMb,
    diskGb,
    resourcePool: attachParent,
    diskPool: diskPooled,
    ...(buildLimits ? { buildLimits } : {}),
    ...(attachParent ? { serviceId: service.id, cgroupParent: serviceCgroupParent(service.id) } : {}),
  };
}

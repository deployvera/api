import assert from "node:assert/strict";
import {
  deploymentResourceShare,
  serviceCgroupParent,
  serviceResourcePoolActive,
  serviceResourcePoolMutationsBlocked,
} from "./deployment-resources.js";

const service = {
  id: "01234567-89ab-4def-8123-456789abcdef",
  cpu_limit: 4,
  memory_mb: 8192,
  disk_gb: 120,
};
assert.deepEqual(deploymentResourceShare(service, 1), {
});
assert.deepEqual(deploymentResourceShare(service, 2), {
});
assert.deepEqual(deploymentResourceShare(service, 3), {
});

const share = deploymentResourceShare(service, 10);
assert.ok(share.cpus * 10 <= service.cpu_limit);
assert.ok(share.memoryMb * 10 <= service.memory_mb);
assert.ok(share.diskGb * 10 <= service.disk_gb);

const activePoolService = {
  ...service,
  resource_pool_state: "ACTIVE",
  resource_pool_activated_at: new Date().toISOString(),
  resource_pool_cpu_limit: 4,
  resource_pool_memory_mb: 8192,
};
const poolEnv = {
  SERVICE_RESOURCE_POOLS_ENABLED: "true",
  COOLIFY_CGROUP_PARENT_SUPPORTED: "true",
};
assert.equal(serviceResourcePoolActive(activePoolService, poolEnv), true);
assert.equal(serviceResourcePoolMutationsBlocked({ resource_pool_state: "ATTACHING" }), true);
assert.equal(serviceResourcePoolMutationsBlocked({ resource_pool_state: "ERROR" }), true);
assert.equal(serviceResourcePoolMutationsBlocked(activePoolService), false);
assert.equal(
  serviceResourcePoolActive({ ...activePoolService, memory_mb: 16384 }, poolEnv),
  false,
);
assert.equal(
  serviceCgroupParent(service.id),
  "deployvera-dv0123456789ab4def8123456789abcdef.slice",
);
assert.deepEqual(deploymentResourceShare(activePoolService, 3, { forcePool: true }), {
  cpus: 4,
  memoryMb: 8192,
  diskGb: 40,
  resourcePool: true,
  serviceId: service.id,
  cgroupParent: "deployvera-dv0123456789ab4def8123456789abcdef.slice",
});
console.log("deployment aggregate resource share smoke: ok");

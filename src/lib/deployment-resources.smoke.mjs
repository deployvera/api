import assert from "node:assert/strict";
import {
  deploymentResourceShare,
  serviceCgroupParent,
  serviceDiskPoolActive,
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
  cpus: 4, memoryMb: 8192, diskGb: 120, resourcePool: false, diskPool: false,
});
assert.deepEqual(deploymentResourceShare(service, 2), {
  cpus: 2, memoryMb: 4096, diskGb: 60, resourcePool: false, diskPool: false,
});
assert.deepEqual(deploymentResourceShare(service, 3), {
  cpus: 1.33, memoryMb: 2730, diskGb: 40, resourcePool: false, diskPool: false,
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
assert.equal(serviceResourcePoolMutationsBlocked({ resource_pool_state: "READY" }), true);
assert.equal(serviceResourcePoolMutationsBlocked({ resource_pool_state: "ATTACHING" }), true);
assert.equal(serviceResourcePoolMutationsBlocked({ resource_pool_state: "ERROR" }), true);
assert.equal(serviceResourcePoolMutationsBlocked({ disk_pool_state: "ATTACHING" }), true);
assert.equal(serviceResourcePoolMutationsBlocked({ disk_pool_state: "ERROR" }), true);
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
  diskPool: false,
  serviceId: service.id,
  cgroupParent: "deployvera-dv0123456789ab4def8123456789abcdef.slice",
});
const activeDiskPoolService = {
  ...service,
  disk_pool_state: "ACTIVE",
  disk_pool_activated_at: new Date().toISOString(),
  disk_pool_disk_gb: 120,
};
const diskPoolEnv = { SERVICE_DISK_POOLS_ENABLED: "true" };
assert.equal(serviceDiskPoolActive(activeDiskPoolService, diskPoolEnv), true);
assert.equal(
  serviceDiskPoolActive({ ...activeDiskPoolService, disk_gb: 121 }, diskPoolEnv),
  false,
);
assert.deepEqual(
  deploymentResourceShare(activeDiskPoolService, 3, { forceDiskPool: true }),
  { cpus: 1.33, memoryMb: 2730, diskGb: 120, resourcePool: false, diskPool: true },
);
console.log("deployment aggregate resource share smoke: ok");

const previousPoolEnv = Object.fromEntries(Object.keys(poolEnv).map(key => [key, process.env[key]]));
try {
  Object.assign(process.env, poolEnv);
  for (const state of ['READY', 'ATTACHING', 'ERROR']) {
    const allocation = deploymentResourceShare({ ...activePoolService, resource_pool_state: state }, 3);
    assert.equal(allocation.cpus, 1.33, 'unverified pools must retain equal hard ceilings');
    assert.equal(allocation.memoryMb, 2730);
    assert.equal(allocation.resourcePool, true, 'maintenance must never strip cgroup-parent');
    assert.equal(allocation.cgroupParent, serviceCgroupParent(service.id));
  }
  process.env.SERVICE_RESOURCE_POOLS_ENABLED = 'false';
  assert.throws(() => deploymentResourceShare(activePoolService, 3), /RESOURCE_POOL_CONFIG_MISMATCH/);
} finally {
  for (const [key, value] of Object.entries(previousPoolEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
console.log('✓ maintenance preserves parent with equal limits; config drift fails closed');

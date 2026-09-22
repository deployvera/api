import assert from "node:assert/strict";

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
console.log("deployment aggregate resource share smoke: ok");


import assert from "node:assert/strict";
import { createStableSyncGate } from "./monitor-sync-gate.js";

let t = 0;
const gate = createStableSyncGate({ maxAgeMs: 600_000, now: () => t });
const live = { id: "d1", status: "LIVE", coolify_app_uuid: "a1", coolify_resource_kind: "APPLICATION" };
const statuses = new Map([["a1", "running:healthy"]]);

assert.equal(gate.shouldSync(live, statuses), true, "first sight syncs");
gate.record(live, statuses);
t = 60_000;
assert.equal(gate.shouldSync(live, statuses), false, "unchanged stable row is skipped");
assert.equal(gate.shouldSync(live, new Map([["a1", "exited:unhealthy"]])), true, "provider status change syncs");
assert.equal(gate.shouldSync({ ...live, status: "FAILED" }, statuses), true, "our status change syncs");
t = 600_001;
assert.equal(gate.shouldSync(live, statuses), true, "max age forces a full sync");
assert.equal(gate.shouldSync(live, null), true, "list unavailable -> old behaviour");
assert.equal(gate.shouldSync({ ...live, status: "BUILDING" }, statuses), true, "transitional always syncs");
assert.equal(gate.shouldSync({ ...live, resource_move_source_service_id: "s" }, statuses), true, "moves always sync");
assert.equal(gate.shouldSync({ ...live, coolify_resource_kind: "SERVICE" }, statuses), true, "SERVICE kind always syncs");
assert.equal(gate.shouldSync({ ...live, coolify_app_uuid: "missing" }, statuses), true, "not in list syncs");
gate.record(live, statuses); t += 1;
gate.forget("d1");
assert.equal(gate.shouldSync(live, statuses), true, "failed sync is forgotten, retried next tick");
gate.record(live, statuses); gate.retain(new Set());
assert.equal(gate.size(), 0, "retain drops rows no longer monitored");
console.log("✓ monitor sync gate: skips only unchanged stable rows, everything else syncs as before");

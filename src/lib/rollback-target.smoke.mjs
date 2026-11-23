import assert from "node:assert/strict";

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40);
const image = (tag, extra = {}) => ({ tag, created_at: "2026-11-23T20:00:00Z", ...extra });
// Live = A. C is a newer image whose deployment FAILED (crash gate); B is the last successful previous version.
const raw = { current: A, images: [image(A, { is_current: true }), image(C), image(B), image(D)] };
const history = [
  { deployment_uuid: "live00000001", status: "finished", commit: A },
  { deployment_uuid: "fail00000002", status: "failed", commit: C },
  { deployment_uuid: "good00000003", status: "finished", commit: B },
  { deployment_uuid: "good00000004", status: "finished", commit: D },
];
const options = selectRollbackOptions(raw, history);
assert.deepEqual(options.map((o) => [o.commit, o.isCurrent]), [[A, true], [B, false]], "only live + last successful previous");
assert.equal(ROLLBACK_PREVIOUS, "previous");

const previous = previousKnownGoodBuild(options, history);
assert.equal(previous.buildId, "good00000003");
assert.equal(previous.commit, B);

// A rollback deployment of the same commit (rollback + roll-forward) resolves to its newest finished build, never a failed one.
const twice = [{ deployment_uuid: "bad000000005", status: "failed", commit: B }, ...history];
assert.equal(previousKnownGoodBuild(options, twice).buildId, "good00000003");
// Prefix commits match like the rest of the rollback flow.
assert.equal(previousKnownGoodBuild([{ commit: B.slice(0, 7), shortCommit: B.slice(0, 7), isCurrent: false }], history).buildId, "good00000003");
// Nothing to roll back to: only the live option, an unfinished entry, or no history.
assert.equal(previousKnownGoodBuild([options[0]], history), null);
assert.equal(previousKnownGoodBuild(options, [{ deployment_uuid: "fail00000002", status: "failed", commit: B }]), null);
assert.equal(previousKnownGoodBuild(options, { deployments: history }).buildId, "good00000003");
assert.equal(previousKnownGoodBuild(null, null), null);
console.log("rollback-target smoke ok");

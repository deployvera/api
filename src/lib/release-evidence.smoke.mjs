import assert from "node:assert/strict";
import { releaseEvidence } from "./release-evidence.js";
const success = { status: "finished", finished_at: "2026-10-01T10:00:00Z" };
for (const status of ["cancelled", "cancelled-by-user", "failed", "queued", "in_progress"]) {
 const state = releaseEvidence([{ status, finished_at: "2026-10-28T10:00:00Z" }, success]);
 assert.equal(state.publishedAt, "2026-10-01T10:00:00.000Z");
 assert.equal(state.attempt.status, status);
 assert.equal(releaseEvidence([{ status }]).publishedAt, null);
}
assert.equal(releaseEvidence([]).attempt, null);
assert.equal(releaseEvidence([{ status: "finished", finished_at: "invalid" }]).publishedAt, null);
console.log("✓ cancelled and failed attempts never become publication dates");

import assert from "node:assert/strict";
import { parseUiFeedback } from "./ui-feedback.js";

assert.deepEqual(parseUiFeedback({ kind: "harman_to_classic", reasons: [], note: "" }), { kind: "harman_to_classic", reasons: [], note: "" });
assert.deepEqual(parseUiFeedback({ kind: "harman_to_classic", reasons: ["slow", "slow", "design"], note: "  yavaş  " }), { kind: "harman_to_classic", reasons: ["slow", "design"], note: "yavaş" });
assert.equal(parseUiFeedback({ kind: "other", reasons: [], note: "" }), null);
assert.equal(parseUiFeedback({ kind: "harman_to_classic", reasons: ["bogus"], note: "" }), null);
assert.equal(parseUiFeedback({ kind: "harman_to_classic", reasons: "slow", note: "" }), null);
assert.equal(parseUiFeedback({ kind: "harman_to_classic", reasons: [], note: "x".repeat(501) }), null);
assert.equal(parseUiFeedback({ kind: "harman_to_classic", reasons: [], note: 5 }), null);
assert.equal(parseUiFeedback(null), null);
assert.ok(parseUiFeedback({ kind: "harman_to_classic", reasons: [], note: "x".repeat(500) }));
console.log("ui-feedback smoke: ok");

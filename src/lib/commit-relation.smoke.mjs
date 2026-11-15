import assert from "node:assert/strict";
import { commitRelation } from "./commit-relation.js";
assert.equal(commitRelation("abcdef1234567890", "ABCDEF1"), "current");
assert.equal(commitRelation("abcdef1234567890", "1234567", [{sha:"1234567"}]), "behind");
assert.equal(commitRelation("abcdef1234567890", "1234567", [], [{sha:"abcdef1"}]), "ahead");
assert.equal(commitRelation("abcdef1234567890", "1234567"), "different");
assert.equal(commitRelation("HEAD", null), "unknown");
console.log("✓ commit relation requires ancestry evidence");

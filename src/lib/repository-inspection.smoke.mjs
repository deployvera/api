import assert from "node:assert/strict";
import { inspectRepository, startupAdvice } from "./repository-inspection.js";

assert.deepEqual(startupAdvice(null), {
  manifestFound: false, packageName: null, startScript: null,
  suggestedStartCommand: null, warning: "manifest_missing",
});
assert.equal(startupAdvice({ name: "demo", scripts: { dev: "vite" } }).warning, "development_only");
assert.equal(startupAdvice({ scripts: { start: "next dev" } }).warning, "development_start");
assert.equal(startupAdvice({ scripts: { start: "next start" } }).suggestedStartCommand, "npm run start");
// startupAdvice biçimi değişmez; detection yalnız inspectRepository sonucuna eklenir.
assert.equal("detection" in startupAdvice(null), false);
const unavailable = { manifestFound: false, packageName: null, startScript: null, suggestedStartCommand: null, warning: "unavailable", detection: null };
assert.deepEqual(await inspectRepository("u", { repoUrl: "not a url" }), unavailable);
assert.deepEqual(await inspectRepository("u", { repoUrl: "https://example.com/a/b", source: "public" }), unavailable);
assert.deepEqual(await inspectRepository("u", { repoUrl: "https://example.com/a/b", source: "unknown" }), unavailable);
console.log("✓ authorized repository package inspection startup advice classification");

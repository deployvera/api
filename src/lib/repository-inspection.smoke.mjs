import assert from "node:assert/strict";

assert.deepEqual(startupAdvice(null), {
  manifestFound: false, packageName: null, startScript: null,
  suggestedStartCommand: null, warning: "manifest_missing",
});
assert.equal(startupAdvice({ name: "demo", scripts: { dev: "vite" } }).warning, "development_only");
assert.equal(startupAdvice({ scripts: { start: "next dev" } }).warning, "development_start");
assert.equal(startupAdvice({ scripts: { start: "next start" } }).suggestedStartCommand, "npm run start");
console.log("✓ authorized repository package inspection startup advice classification");

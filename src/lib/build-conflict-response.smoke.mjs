import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = appSource;
const deployments = fs.readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
const coolify = fs.readFileSync(new URL("./coolify.js", import.meta.url), "utf8");

assert.match(
  source,
  /\["BUILD_IN_PROGRESS", "BUILD_NOT_RUNNING"/,
  "an active account build must be returned as an HTTP conflict",
);

const manualDeploy = deployments.match(
  /export async function deploy\(userId, deploymentId,[\s\S]*?\n}\n\n\/\*\*/,
)?.[0] ?? "";
assert.ok(manualDeploy, "manual deployment function must remain discoverable");
assert.doesNotMatch(
  manualDeploy,
  /acquireBuildSlot/,
  "manual redeploy must let Coolify queue a second build",
);
assert.match(
  manualDeploy,
  /setStatus\(userId, deploymentId, "QUEUED"\)/,
  "a newly accepted manual redeploy must be reported as queued",
);

const providerDeploy = coolify.match(
  /export async function triggerDeploy\(uuid,[\s\S]*?\n}\n\n(?=\/\/|let |export )/,
)?.[0] ?? "";
assert.ok(providerDeploy, "Coolify deployment trigger must remain discoverable");
assert.doesNotMatch(
  providerDeploy,
  /some\(\(entry\).*queued.*in_progress.*running/s,
  "the provider trigger must let Coolify own deployment queue ordering",
);

assert.match(deployments, /diagnosis\.code === "source_transfer"/, "transient Git transfer failures must be retried once");

console.log("build conflict response smoke test passed");

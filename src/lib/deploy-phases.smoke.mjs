import assert from "node:assert/strict";
import { derivePhases } from "./deploy-phases.js";

const T = (base, s) => new Date(Date.parse(base) + s * 1000).toISOString();
const mk = (base, rows) => rows.map(([s, output]) => ({ timestamp: T(base, s), output }));
const B = "2026-11-23T18:01:03.000Z";

// Real demo-app logs (owner's app, 2026-11-23), trimmed.
const BUILD_RUN = mk(B, [
  [0, "Docker 29.9.3 with BuildKit and Buildx detected on deployment server (localhost)."],
  [0, "Starting deployment of owner/portfolio:main to localhost."],
  [1, "Preparing container with helper image: docker.io/coollabsio/coolify-helper:1.0.19"],
  [5, "Importing owner/portfolio:main (commit sha 520389cdea) to /artifacts/x."],
  [10, "Generating nixpacks configuration with: nixpacks plan -f json"],
  [12, "Building docker image started."],
  [13, "DeployVera build limits: memory=8g swap=0 cpu-quota=400000 (period 100000)."],
  [236, "Building docker image completed."],
  [237, "Rolling update started."],
  [241, "New container started."],
  [241, "Healthcheck is disabled. Checking that the new container keeps running (15s + 5s)."],
  [261, "New container kept running without restarts."],
  [261, "Waiting 5 seconds for the proxy to send traffic to the new container."],
  [266, "Removing old containers."],
  [269, "Rolling update completed."],
]);
const full = derivePhases({ status: "finished", started_at: B, finished_at: T(B, 270), created_at: B }, BUILD_RUN);
assert.deepEqual(full.phases.map((p) => p.id), ["source", "build", "image", "start", "health", "switch", "live"]);
assert.ok(full.phases.every((p) => p.state === "done"));
assert.equal(full.phases.find((p) => p.id === "source").seconds, 12);
assert.equal(full.phases.find((p) => p.id === "build").seconds, 224);
assert.equal(full.phases.find((p) => p.id === "health").seconds, 20);
assert.equal(full.reused, false);

// Mid-run: in the build step, later phases are listed as pending.
const mid = derivePhases({ status: "in_progress", started_at: B }, BUILD_RUN.slice(0, 7));
assert.equal(mid.current, "build");
assert.equal(mid.phases.find((p) => p.id === "build").state, "running");
assert.equal(mid.phases.find((p) => p.id === "source").state, "done");
assert.equal(mid.phases.find((p) => p.id === "live").state, "pending");
assert.equal(mid.phases.find((p) => p.id === "build").seconds, null);

// Unchanged commit: Coolify reuses the image, build is skipped, no image export.
const REUSE = mk(B, [
  [0, "Starting deployment of owner/portfolio:main to localhost."],
  [1, "Preparing container with helper image: docker.io/coollabsio/coolify-helper:1.0.19"],
  [5, "No build configuration changed & image found (q9eaid4n:520389cd) with the same Git Commit SHA. Build step skipped."],
  [6, "----------------------------------------"],
  [6, "Rolling update started."],
  [8, "New container started."],
  [28, "New container kept running without restarts."],
  [33, "Removing old containers."],
  [37, "Rolling update completed."],
]);
const skip = derivePhases({ status: "finished", started_at: B, finished_at: T(B, 38) }, REUSE);
assert.equal(skip.reused, true);
assert.equal(skip.phases.find((p) => p.id === "build").state, "skipped");
assert.ok(!skip.phases.some((p) => p.id === "image"));
assert.equal(skip.phases.find((p) => p.id === "source").seconds, 5);

// Failure during the build keeps the failing phase marked, later ones pending/absent.
const fail = derivePhases({ status: "failed", started_at: B, finished_at: T(B, 60) }, BUILD_RUN.slice(0, 7));
assert.equal(fail.state, "failed");
assert.equal(fail.current, "build");
assert.equal(fail.phases.find((p) => p.id === "build").state, "failed");
assert.ok(!fail.phases.some((p) => p.id === "image" || p.id === "live"));

// Health failure.
const unhealthy = derivePhases({ status: "failed", started_at: B, finished_at: T(B, 300) },
  [...BUILD_RUN.slice(0, 10), { timestamp: T(B, 262), output: "New container is unhealthy." }]);
assert.equal(unhealthy.current, "health");
assert.equal(unhealthy.phases.find((p) => p.id === "health").state, "failed");

// Queued.
const q = derivePhases({ status: "queued", created_at: B }, []);
assert.deepEqual(q.phases.map((p) => [p.id, p.state]), [["queued", "running"]]);

// Waited in queue before starting: queued shows as done.
const waited = derivePhases({ status: "finished", created_at: B, started_at: T(B, 30), finished_at: T(B, 300) }, mk(B, BUILD_RUN.map((e, i) => [30 + i, e.output])));
assert.equal(waited.phases[0].id, "queued");
assert.equal(waited.phases[0].seconds, 30);

// Unknown log format never yields a guessed phase.
const unknown = derivePhases({ status: "in_progress", started_at: B }, mk(B, [[0, "something entirely new"], [1, "and another"]]));
assert.equal(unknown.generic, true);
assert.deepEqual(unknown.phases, []);
assert.equal(unknown.current, null);

// Phases never move backwards, ANSI is tolerated, cache ratio detected.
const cachedLog = mk(B, [
  [0, "Starting deployment of a to b."],
  [2, "\u001B[0mBuilding docker image started."],
  [3, "#5 CACHED\n#6 CACHED\n#7 CACHED\n#8 DONE 3.2s"],
  [4, "Importing late line (commit sha abc)"],
  [9, "Building docker image completed."],
]);
const cachedRun = derivePhases({ status: "in_progress", started_at: B }, cachedLog);
assert.equal(cachedRun.cached, true);
assert.equal(cachedRun.phases.find((p) => p.id === "source").seconds, 2);
console.log("deploy-phases smoke ok");

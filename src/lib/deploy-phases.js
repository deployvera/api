/**
 * Deployment phase summary derived from a Coolify deployment log.
 *
 * Customers read the whole deployment as one long "build". This module turns the
 * timestamped log entries into the ordered phases a deployment really goes
 * through, each with a state and elapsed time. Pure function: no I/O, no extra
 * Coolify calls; it only reads the entries `toBuild` already has in hand.
 *
 * UPDATE HERE when Coolify's log lines change: PHASE_MARKERS is the single table.
 * Markers come from Coolify 4.7.6 ApplicationDeploymentJob.php (patched by us).
 * Matching is deliberately loose (case-insensitive, substring-ish) because other
 * work changes log wording; an unknown format yields `generic: true`, never a
 * wrong phase.
 */

/** Display order. `queued` and `image` are only listed when they actually occurred. */
export const PHASE_ORDER = ["queued", "source", "build", "image", "start", "health", "switch", "live"];

/**
 * A log line that STARTS a phase. A phase never moves backwards: a marker for an
 * earlier phase seen later is ignored. First match per phase wins.
 */
export const PHASE_MARKERS = [
  { phase: "source", re: /Starting deployment of|Preparing container with helper image|Importing .+ \(commit sha|Cloning into|git (?:clone|fetch)|Checking out/i },
  { phase: "build", re: /Building docker image (?:started|with)|Building (?:new )?(?:docker )?image started/i },
  { phase: "image", re: /Building docker image completed|exporting (?:to image|layers|manifest)|writing image sha256|Pushing image|Pulling image \S+ from the Docker registry/i },
  { phase: "start", re: /Rolling update started|Starting new application|Starting container/i },
  { phase: "health", re: /New container started|Waiting for healthcheck|Healthcheck is disabled|Using the custom healthcheck|Waiting for the start period|Attempt \d+ of \d+/i },
  { phase: "switch", re: /New container is healthy|New container kept running|Waiting \d+ seconds for the proxy|proxy labels changed|Removing old containers?/i },
  { phase: "live", re: /Rolling update completed/i },
];

/** Image exists for this commit and nothing changed: Coolify skips the build step. */
export const REUSE_MARKER = /Build step skipped|No build configuration changed (?:&|and) image found|image found .{0,120}same Git Commit/i;
/** A failure line seen while a phase was running marks that phase as failed. */
const FAIL_MARKER = /New container is (?:not healthy|unhealthy)|exited or is restart-looping|Deployment failed|rolling back to the old container/i;
const CACHED_LINE = /^#\d+\s+CACHED\b|\bUsing cache\b/m;
const DONE_STEP = /^#\d+\s+DONE\b/gm;
const CACHED_STEP = /^#\d+\s+CACHED\b/gm;

const toMs = (value) => {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? ms : null;
};

const clean = (text) => String(text ?? "").replace(/\u001B\[[0-9;]*m/g, "");

/**
 * @param {object} raw Coolify deployment record (status, created_at, started_at, finished_at)
 * @param {Array<{output?:string,timestamp?:string}>} entries parsed log entries (hidden ones included)
 * @returns {{current:string|null,state:string,generic:boolean,reused:boolean,cached:boolean|null,phases:Array}}
 */
export function derivePhases(raw, entries = []) {
  const status = String(raw?.status || "").toLowerCase();
  const failed = status === "failed" || status === "error";
  const cancelled = status === "cancelled" || status === "cancelled-by-user";
  const finished = status === "finished";
  const running = status === "in_progress" || status === "running";
  const queued = status === "queued";

  const starts = new Map(); // phase -> ms (or null when the entry had no usable timestamp)
  let maxIndex = -1;
  let reused = false;
  let reuseAt = null;
  let sawFailure = false;
  let lastStamp = null;
  let output = "";

  for (const entry of entries) {
    const text = clean(entry?.output);
    if (!text.trim()) continue;
    const stamp = toMs(entry.timestamp);
    if (stamp !== null) lastStamp = stamp;
    output += `${text}\n`;
    if (REUSE_MARKER.test(text) && !reused) { reused = true; reuseAt = stamp; }
    if (FAIL_MARKER.test(text)) sawFailure = true;
    for (const { phase, re } of PHASE_MARKERS) {
      const index = PHASE_ORDER.indexOf(phase);
      if (index < maxIndex || starts.has(phase) || !re.test(text)) continue;
      starts.set(phase, stamp);
      maxIndex = index;
    }
  }
  // A health failure line can arrive without a health marker having matched first.
  if (sawFailure && !starts.has("health") && starts.has("start")) starts.set("health", lastStamp);

  const createdMs = toMs(raw?.created_at);
  const startedMs = toMs(raw?.started_at) ?? starts.get("source") ?? toMs(entries.find((e) => e?.timestamp)?.timestamp);
  const finishedMs = toMs(raw?.finished_at) ?? (finished || failed || cancelled ? lastStamp : null);

  if (queued) {
    return { current: "queued", state: "running", generic: false, reused: false, cached: null,
      phases: [{ id: "queued", state: "running", startedAt: createdMs ? new Date(createdMs).toISOString() : null, seconds: null }] };
  }
  if (!starts.size) {
    // Nothing recognised: say "in progress", never guess a phase.
    return { current: null, state: running ? "running" : failed ? "failed" : finished ? "done" : "cancelled", generic: true, reused: false, cached: null, phases: [] };
  }

  // Phases that took part, in order. Reuse: the build step is "skipped", no image export.
  const seen = PHASE_ORDER.filter((phase) => starts.has(phase));
  const present = new Set(seen);
  if (reused) { present.add("build"); present.delete("image"); }
  if (finished) present.add("live");
  const waited = createdMs !== null && startedMs !== null && startedMs - createdMs >= 2000;
  const list = PHASE_ORDER.filter((phase) => present.has(phase) || (phase === "queued" && waited));
  // A running deployment also lists what is still ahead so the customer sees the road.
  if (running) for (const phase of ["start", "health", "switch", "live"]) if (!list.includes(phase) && PHASE_ORDER.indexOf(phase) > maxIndex) list.push(phase);
  list.sort((a, b) => PHASE_ORDER.indexOf(a) - PHASE_ORDER.indexOf(b));

  const stampOf = (phase) => {
    if (phase === "queued") return createdMs;
    if (phase === "build" && reused && !starts.has("build")) return reuseAt ?? starts.get("source") ?? startedMs;
    return starts.get(phase) ?? null;
  };
  // Current phase = the last one that started (reused deployments jump past build).
  const lastReached = [...list].reverse().find((phase) => starts.has(phase)) ?? "source";
  const currentPhase = reused && !starts.has("start") ? "build" : lastReached;
  const endOfRun = finishedMs ?? lastStamp;

  const phases = list.map((id, i) => {
    const begin = stampOf(id);
    const index = PHASE_ORDER.indexOf(id);
    const reached = id === "queued" || id === "build" && reused || starts.has(id);
    let state;
    if (!reached) state = "pending";
    else if (id === "build" && reused) state = "skipped";
    else if (finished) state = "done";
    else if (index < PHASE_ORDER.indexOf(currentPhase)) state = "done";
    else if (id === currentPhase) state = failed || sawFailure && !running ? "failed" : cancelled ? "cancelled" : running ? "running" : "done";
    else state = "pending";
    const next = list.slice(i + 1).map(stampOf).find((value) => value !== null && value !== undefined) ?? null;
    const end = id === "queued" && startedMs !== null ? startedMs : id === currentPhase && !finished ? (state === "running" ? null : endOfRun) : (next ?? endOfRun);
    const seconds = state === "pending" || state === "running" || begin === null || end === null ? null : Math.max(0, Math.round((end - begin) / 1000));
    return { id, state, startedAt: begin !== null && state !== "pending" ? new Date(begin).toISOString() : null, seconds: state === "skipped" ? 0 : seconds };
  });
  if (finished) { const live = phases.find((p) => p.id === "live"); if (live) { live.state = "done"; live.seconds = 0; } }

  const doneSteps = (output.match(DONE_STEP) || []).length;
  const cachedSteps = (output.match(CACHED_STEP) || []).length;
  const cached = reused ? null : (doneSteps + cachedSteps >= 3 || CACHED_LINE.test(output))
    ? cachedSteps > 0 && cachedSteps / Math.max(1, doneSteps + cachedSteps) >= 0.6 : null;

  return {
    current: currentPhase,
    state: failed ? "failed" : cancelled ? "cancelled" : finished ? "done" : "running",
    generic: false,
    reused,
    cached,
    phases,
  };
}

import { z } from "zod";
import { ApiError } from "./client.js";
import { explainReason } from "./diagnosis.js";

export const TERMINAL = new Set(["finished", "failed", "error", "cancelled", "cancelled-by-user"]);
const FAILED = new Set(["failed", "error"]);
const POLL_SECONDS = 5;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA = /^[0-9a-f]{7,64}$/i;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = encodeURIComponent;

// Kimlikler API yoluna eklenir; encodeURIComponent ".." gibi değerleri değiştirmez. Bu yüzden
// kesin desenlerle doğrulanır (sunucu: UUID ve Coolify deployment_uuid biçimi).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUILD_ID = /^[A-Za-z0-9_-]{6,100}$/;
export const ID_PATTERNS = { UUID, BUILD_ID };
const projectId = z.string().regex(UUID, "Project id must be a UUID from list_projects.").describe("Project id (UUID) from list_projects.");
const approvalId = z
  .string()
  .regex(/^apr_[A-Za-z0-9_-]{4,128}$/, "Approval id like apr_...")
  .optional()
  .describe("Id of an approved approval request for this exact action.");
const buildId = z.string().regex(BUILD_ID, "Build id must be 6-100 letters, digits, - or _.").describe("Build id from deploy, get_build or the build history.");

/** Removes anything that looks like a DeployVera token from text. */
export function redact(text, secrets = []) {
  let out = String(text ?? "").replace(/dvp_[A-Za-z0-9_-]{8,}/g, "dvp_***");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("***");
  }
  return out;
}

const ok = (data, secrets = []) => ({
  content: [{ type: "text", text: redact(JSON.stringify(data, null, 2), secrets) }],
});

const fail = (error, secrets = []) => ({
  isError: true,
  content: [{
    type: "text",
    text: redact(
      error instanceof ApiError ? error.message : `Unexpected error: ${error?.message || "unknown"}`,
      secrets,
    ),
  }],
});

const approvalHeaders = (id) => (id ? { "X-DeployVera-Approval": id } : undefined);

/** Tool result (not an error) telling the model to show the approval link and retry with approval_id. */
function approvalPrompt(approval) {
  const a = approval.action && typeof approval.action === "object" ? approval.action : null;
  const what = a ? [a.kind, a.projectName, a.detail].filter((v) => typeof v === "string" && v).join(" / ") : "";
  const lines = [
    "Bu işlem için kullanıcı onayı gerekiyor. / This action needs the user's approval.",
    ...(what ? [`İşlem / Action: ${what}`] : []),
    `Kullanıcıya şu bağlantıyı göster ve tarayıcıda onaylamasını iste / Show the user this link and ask them to approve in the browser: ${approval.approvalUrl}`,
    `Son geçerlilik / Expires: ${approval.expiresAt ?? "10 minutes"}`,
    `Onaylandıktan sonra aynı aracı aynı parametrelerle ve approval_id="${approval.approvalId}" ile tekrar çağır. / After approval, call the same tool again with the same arguments plus approval_id="${approval.approvalId}".`,
    "Kullanıcı adına kendin onaylamaya çalışma. / Never try to approve on the user's behalf. check_approval shows the status.",
  ];
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

const pick = (row, ...keys) => {
  for (const key of keys) if (row?.[key] !== undefined && row?.[key] !== null) return row[key];
  return null;
};

function liveUrl(row) {
  const host = pick(row, "custom_domain", "customDomain", "domain");
  if (!host) return null;
  return /^https?:\/\//i.test(host) ? host : `https://${host}`;
}

function compactBuild(build) {
  if (!build) return null;
  return {
    id: build.id ?? null,
    status: build.status ?? null,
    commit: build.commit ?? null,
    commit_message: build.commitMessage ?? null,
    started_at: build.startedAt ?? null,
    finished_at: build.finishedAt ?? null,
    duration_seconds: build.durationSeconds ?? null,
    trigger: build.trigger ?? null,
    ...(build.failureDiagnosis ? { failure_reason: build.failureDiagnosis.code } : {}),
  };
}

function compactProject(row) {
  return {
    id: row.id,
    name: pick(row, "name", "label"),
    status: pick(row, "status"),
    kind: pick(row, "coolify_resource_kind", "kind"),
    live_url: liveUrl(row),
    repo: pick(row, "repo_url", "repoUrl"),
    branch: pick(row, "branch"),
    auto_deploy: pick(row, "auto_deploy", "autoDeploy"),
    last_deployed_at: pick(row, "last_deployed_at", "lastDeployedAt"),
  };
}


/** Allowlisted, secret-free database row. Anything not named here is dropped. */
function compactDatabase(row, service) {
  return {
    id: row.id,
    name: pick(row, "name"),
    database_name: pick(row, "database_name"),
    engine: pick(row, "engine"),
    status: pick(row, "status"),
    service_id: pick(row, "service_id") ?? service?.id ?? null,
    service_name: pick(row, "service_label") ?? pick(service, "label", "name"),
    service_status: pick(row, "service_status") ?? pick(service, "status"),
    created_at: pick(row, "created_at"),
  };
}

async function listServiceDatabases(client, service) {
  const res = await client.get(`/services/${enc(service.id)}/managed-databases`);
  const rows = Array.isArray(res.databases) ? res.databases : [];
  return { rows: rows.map((row) => compactDatabase(row, service)), quota: res.quota ?? null };
}

async function latestBuildId(client, id) {
  const { builds } = await client.get(`/deployments/${enc(id)}/builds`, { take: 1 });
  return Array.isArray(builds) && builds[0]?.id ? builds[0].id : null;
}

function tailLines(text, n) {
  const lines = String(text ?? "").split("\n");
  return lines.slice(-n).join("\n");
}

  const tool = (name, { __secrets, ...rawDef }, handler) => {
    // Directories (e.g. claude.ai) read the human name from annotations.title.
    return server.registerTool(name, def, async (args) => {
      try {
        return await handler(args);
      } catch (error) {
      }
    });
  };

  async function fetchBuild(id, bid) {
    const resolved = bid || (await latestBuildId(client, id));
    if (!resolved) throw new ApiError("This project has no builds yet. Call deploy to create one.", { status: 404, code: "NO_BUILDS" });
    const { build } = await client.get(`/deployments/${enc(id)}/builds/${enc(resolved)}`);
    return build;
  }

  // ------------------------------------------------------------ reads ---
  tool("list_projects", {
    title: "List DeployVera projects",
    description:
      "Lists the signed-in user's DeployVera projects with id, name, status, live URL, repository, branch and last deploy time. Build details are not included.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const { deployments } = await client.get("/deployments");
    const projects = (Array.isArray(deployments) ? deployments : []).map(compactProject);
    return ok({ count: projects.length, projects });
  });

  tool("get_project", {
    title: "Get project details",
    description:
      "Returns one project's status, live URL, repository and branch, latest build, and whether the live commit is behind the branch head.",
    inputSchema: { project_id: projectId },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ project_id }) => {
    const id = enc(project_id);
    const [dep, builds, commit] = await Promise.allSettled([
      client.get(`/deployments/${id}`),
      client.get(`/deployments/${id}/builds`, { take: 1 }),
      client.get(`/deployments/${id}/commit-status`),
    ]);
    const serviceId = dep.status === "fulfilled" ? dep.value.deployment?.service_id ?? dep.value.deployment?.serviceId : null;
    const dbs = serviceId
      ? await listServiceDatabases(client, { id: serviceId }).then((r) => r.rows.map(({ id: dbId, name, engine, status }) => ({ id: dbId, name, engine, status })), () => null)
      : null;
    if (dep.status === "rejected") throw dep.reason;
    const latest = builds.status === "fulfilled" ? builds.value.builds?.[0] : null;
    const c = commit.status === "fulfilled" ? commit.value : null;
    return ok({
      project: compactProject(dep.value.deployment),
      latest_build: compactBuild(latest),
      ...(dbs && dbs.length ? { databases: dbs } : {}),
      commit_status: c
        ? { state: c.state ?? null, latest_commit: c.latest ?? null, deployed_commit: c.deployed ?? null, branch: c.branch ?? null, source_error: c.sourceError ?? null }
        : { unavailable: commit.reason?.message ?? "not available" },
    });
  });

  tool("list_databases", {
    title: "List managed databases",
    description:
      "Lists the user's managed databases across all projects with id, name, engine, status, and the project they belong to. Connection details and credentials are never included.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const { services } = await client.get("/services");
    const list = (Array.isArray(services) ? services : []).filter((svc) => svc?.id).slice(0, 50);
    const results = await Promise.allSettled(list.map((svc) => listServiceDatabases(client, svc)));
    const databases = [];
    const quotas = {};
    let unavailable = 0;
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        databases.push(...r.value.rows);
        if (r.value.quota) quotas[list[i].id] = r.value.quota;
      } else if (!(r.reason instanceof ApiError) || r.reason.status !== 404) unavailable += 1;
    });
    return ok({
      count: databases.length,
      databases,
      ...(Object.keys(quotas).length ? { quota_per_project: quotas } : {}),
      ...(unavailable ? { unavailable_projects: unavailable } : {}),
    });
  });

  tool("get_database_logs", {
    title: "Get managed database logs",
    description:
      "Returns the last lines of a managed database's sanitized operational log (queries, row data and credentials are redacted).",
    inputSchema: {
      database_id: z.string().regex(UUID, "Database id must be a UUID from list_databases.").describe("Database id (UUID) from list_databases."),
      tail: z.number().int().min(1).max(500).default(100).describe("Number of last lines (max 500)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ database_id, tail = 100 }) => {
    const res = await client.get(`/managed-databases/${enc(database_id)}/logs`, { lines: tail });
    return ok({ database_id, tail, log: tailLines(typeof res.logs === "string" ? res.logs : "", tail), fetched_at: res.fetchedAt ?? null });
  });

  tool("get_build", {
    title: "Get build status",
    description:
      "Returns a build's status (queued, in_progress, finished, failed, error, cancelled); the latest build when build_id is omitted. With wait_seconds (0-120) it polls every 5 seconds until the build ends or the time runs out.",
    inputSchema: {
      project_id: projectId,
      build_id: buildId.optional().describe("Defaults to the latest build."),
      wait_seconds: z.number().int().min(0).max(120).default(0).describe("Poll every 5 s until a terminal state or this many seconds pass (0 = single check)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ project_id, build_id, wait_seconds = 0 }) => {
    let build = await fetchBuild(project_id, build_id);
    let waited = 0;
    while (!TERMINAL.has(build.status) && waited < wait_seconds) {
      const step = Math.min(POLL_SECONDS, wait_seconds - waited);
      await sleep(step * 1000);
      waited += step;
      build = await fetchBuild(project_id, build.id || build_id);
    }
    const terminal = TERMINAL.has(build.status);
    return ok({
      build: compactBuild(build),
      terminal,
      ...(wait_seconds > 0 && !terminal ? { timed_out: true, hint: "Still running; call get_build again with wait_seconds." } : {}),
      ...(FAILED.has(build.status) ? { hint: "Build failed. Call explain_build_failure for the cause and fix steps." } : {}),
    });
  });

  tool("get_build_logs", {
    title: "Get build or runtime logs",
    description:
      "Returns the last lines of a build log (sanitized), or of the running container's log when source is \"runtime\". Uses the latest build when build_id is omitted.",
    inputSchema: {
      project_id: projectId,
      build_id: buildId.optional(),
      tail: z.number().int().min(1).max(1000).default(200).describe("Number of last lines (max 1000)."),
      source: z.enum(["build", "runtime"]).default("build"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ project_id, build_id, tail = 200, source = "build" }) => {
    if (source === "runtime") {
      const res = await client.get(`/deployments/${enc(project_id)}/logs`, { lines: tail });
      const raw = typeof res.logs === "string" ? res.logs : res.logs?.logs ?? JSON.stringify(res.logs ?? "");
      return ok({ source, tail, log: tailLines(raw, tail) });
    }
    const build = await fetchBuild(project_id, build_id);
    return ok({ source, build_id: build.id, status: build.status, tail, log: tailLines(build.log, tail) });
  });

  tool("explain_build_failure", {
    title: "Explain a failed build",
    description:
      "For a failed build, returns the detected reason code, a plain-English cause, suggested fix steps and the last ~40 log lines. Uses the latest build when build_id is omitted.",
    inputSchema: { project_id: projectId, build_id: buildId.optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ project_id, build_id }) => {
    const build = await fetchBuild(project_id, build_id);
    if (!FAILED.has(build.status) && !build.startupWarning) {
      return ok({
        build: compactBuild(build),
        failed: false,
        message: TERMINAL.has(build.status)
          ? `Build status is "${build.status}", not a failure.`
          : `Build is still "${build.status}". Call get_build with wait_seconds to wait for the result.`,
      });
    }
    const diag = build.failureDiagnosis;
    return ok({
      build: compactBuild(build),
      failed: FAILED.has(build.status),
      reason: explainReason(diag?.code ?? "unknown", diag?.confidence ?? "possible", build.startupWarning ?? null),
      log_tail: tailLines(build.log, 40),
      next: "Fix the cause (code change: edit and push; configuration: set_env_vars), then call deploy and get_build with wait_seconds=120.",
    });
  });

  tool("list_env_vars", {
    title: "List environment variable keys",
    description:
      "Lists a project's environment variable keys with their flags (build_time, multiline, has_value). Values are never returned.",
    inputSchema: { project_id: projectId },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ project_id }) => {
    const { envs } = await client.get(`/deployments/${enc(project_id)}/envs`);
    const vars = (Array.isArray(envs) ? envs : []).map((e) => ({
      key: e.key,
      build_time: e.is_buildtime === true,
      multiline: e.is_multiline === true,
      has_value: typeof e.has_value === "boolean" ? e.has_value : typeof e.value === "string" ? e.value.length > 0 : Boolean(e.value),
      value: "***",
    }));
    return ok({ count: vars.length, vars });
  });

  // -------------------------------------------------------- mutations ---
  tool("deploy", {
    title: "Deploy a project",
    description:
      "Starts a deployment of the project's configured branch (latest commit), or of a specific commit when commit_sha is given. Only code already pushed to Git is deployed. commit_sha requires a connected Git provider (GitHub/GitLab/Gitea app). Fails with BUILD_IN_PROGRESS while a build is running. If the user's connection requires approval for deploys, it returns an approval link and approval_id instead of deploying; passing an approved approval_id performs the deploy.",
    inputSchema: {
      project_id: projectId,
      commit_sha: z.string().regex(SHA, "Hex commit sha, 7-64 chars").optional().describe("Deploy this commit instead of the branch head."),
      approval_id: approvalId,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ project_id, commit_sha, approval_id }) => {
    const id = enc(project_id);
    const before = await latestBuildId(client, project_id).catch(() => null);
    const res = commit_sha
      ? await client.post(`/deployments/${id}/repository-commits/${enc(commit_sha)}/deploy`, {}, approvalHeaders(approval_id))
      : await client.post(`/deployments/${id}/deploy`, {}, approvalHeaders(approval_id));
    // The deploy route returns the project row, not the build id: find the new build.
    let newBuild = null;
    for (let attempt = 0; attempt < 4 && !newBuild; attempt++) {
      if (attempt > 0) await sleep(1500);
      const found = await latestBuildId(client, project_id).catch(() => null);
      if (found && found !== before) newBuild = found;
    }
    return ok({
      triggered: true,
      project_status: res.deployment?.status ?? null,
      commit: commit_sha ?? "latest of the configured branch",
      build_id: newBuild,
      next: newBuild
        ? `Call get_build with project_id and build_id="${newBuild}" and wait_seconds=120 to follow it.`
        : "Build id not visible yet. Call get_build with project_id (no build_id) and wait_seconds=120 to follow the latest build.",
    });
  });

  tool("set_env_vars", {
    title: "Set environment variables",
    description:
    inputSchema: {
      project_id: projectId,
      vars: z.record(z.string(), z.string()).describe("Map of KEY to value."),
      build_time: z.boolean().optional().describe("Mark all given variables as build-time."),
      apply: z.boolean().default(false).describe("Restart the app now so runtime variables take effect."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    __secrets: (args) => Object.values(args?.vars ?? {}),
    const entries = Object.entries(vars);
    if (entries.length === 0) throw new ApiError("vars is empty.", { code: "ENV_EMPTY" });
    if (entries.length > 200) throw new ApiError("At most 200 variables per call.", { code: "ENV_TOO_MANY" });
    const bad = entries.map(([k]) => k).filter((k) => !ENV_KEY.test(k));
    if (bad.length) throw new ApiError(`Invalid variable name(s): ${bad.slice(0, 5).join(", ")}. Use letters, digits and underscore; do not start with a digit.`, { code: "ENV_KEY_INVALID" });
    const res = await client.post(`/deployments/${enc(project_id)}/envs/bulk`, {
      vars: entries.map(([key, value]) => ({ key, value, ...(build_time !== undefined ? { buildTime: build_time } : {}) })),
    const applyMode = res.applyMode ?? null;
    let applied = false;
    let note;
    if (apply && applyMode === "REBUILD") {
      note = "These variables need a rebuild, not a restart. Call deploy to apply them.";
    } else if (apply) {
    } else {
      note = applyMode === "REBUILD"
        ? "Saved. They take effect on the next build: call deploy."
        : "Saved. Call set_env_vars again with apply=true, or deploy, for them to take effect.";
    }
    return ok({
      saved: res.saved ?? null,
      skipped: res.skipped ?? [],
      apply_mode: applyMode,
      applied,
      note,
    }, entries.map(([, v]) => v));
  });

  tool("delete_env_var", {
    title: "Delete an environment variable",
    description:
      "Permanently deletes one environment variable by key; the running app keeps the old value until it restarts or is redeployed. Requires the user's approval in the browser: without an approved approval_id it returns an approval link and approval_id instead of deleting.",
    inputSchema: { project_id: projectId, key: z.string().min(1).describe("Variable name, e.g. DATABASE_URL."), approval_id: approvalId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ project_id, key, approval_id }) => {
    const id = enc(project_id);
    const { envs } = await client.get(`/deployments/${id}/envs`);
    const match = (Array.isArray(envs) ? envs : []).find((e) => e.key === key);
    if (!match?.uuid) throw new ApiError(`No environment variable named "${key}". Call list_env_vars to see the keys.`, { status: 404, code: "ENV_NOT_FOUND" });
    await client.delete(`/deployments/${id}/envs/${enc(match.uuid)}`, approvalHeaders(approval_id));
    return ok({ deleted: key, note: "Redeploy or restart for the removal to take effect." });
  });

  tool("rollback", {
    description:
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ project_id, build_id, approval_id }) => {
    return ok({ triggered: true, project_status: res.deployment?.status ?? null, next: "Call get_build with wait_seconds=120 (no build_id) to follow the rollback." });
  });

  tool("check_approval", {
    title: "Check an approval request",
    description:
      "Returns the status of an approval request (pending, approved, denied, expired or used). It cannot approve anything; only the user can, in the DeployVera panel.",
    inputSchema: { approval_id: z.string().regex(/^apr_[A-Za-z0-9_-]{4,128}$/, "Approval id like apr_...").describe("The approval id from the approval link result.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ approval_id }) => {
    const res = await client.get(`/approvals/${enc(approval_id)}/status`);
    const status = typeof res.status === "string" ? res.status : "unknown";
    const next = {
      pending: "Not approved yet. Ask the user to open the approval link, then check again.",
      approved: "Approved. Call the original tool again with the same arguments and this approval_id.",
      denied: "The user denied it. Do not retry.",
      expired: "Expired. Call the original tool again without approval_id for a new link.",
      used: "Already used by an earlier call.",
    }[status] ?? "Unknown status. Call the original tool again without approval_id for a new link.";
    return ok({ approval_id, status, next });
  });

  tool("cancel_build", {
    title: "Cancel a running build",
    description: "Cancels a queued or running build. Fails if the build has already finished.",
    inputSchema: { project_id: projectId, build_id: buildId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ project_id, build_id }) => {
    const res = await client.post(`/deployments/${enc(project_id)}/builds/${enc(build_id)}/cancel`);
    return ok({ cancelled: true, project_status: res.deployment?.status ?? null });
  });
}

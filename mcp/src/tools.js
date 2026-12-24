import { z } from "zod";
import { internalMode, brandText } from "./brand.js";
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
const serviceId = z.string().regex(UUID, "Service id must be a UUID from list_services.").describe("Service id (UUID) from list_services.");
const BRANCH = /^[a-z0-9][a-z0-9._/-]*$/i;
const DOMAIN = /^[^\s/?#@:]{3,253}$/;
const domainName = z.string().regex(DOMAIN, "Domain like example.com (no scheme, path or port).").describe("Domain name, e.g. example.com or app.example.com.");
const includeWww = z.boolean().optional().describe("Also attach www.<domain>. Defaults to true for a bare domain (example.com), false for a subdomain; use the same value in start_domain_verification and set_domain.");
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

export function redactFeedback(text) {
  return redact(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\bdv[a-z]_[A-Za-z0-9_-]{8,}/gi, internalMode() ? "[redacted credential]" : "[redacted DeployVera credential]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{12,}/g, "[redacted key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted jwt]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[redacted]@")
    .replace(/\b([A-Za-z0-9_.-]*(?:password|passwd|parola|şifre|sifre|secret|token|jeton|api[_-]?key|anahtar|credential)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/\b[A-Z][A-Z0-9_]{2,}=(?:"[^"]*"|'[^']*'|[^\s,;]+)/g, (m) => `${m.split("=")[0]}=[redacted]`)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted email]");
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

const PANEL_ORDER = "https://deployvera.com/clientarea";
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
    custom_domain: pick(row, "custom_domain", "customDomain"),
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

/** Registers the 22 DeployVera tools on an McpServer. */
export function registerTools(server, { client, sleep = defaultSleep, env = process.env }) {
  const internal = internalMode(env);
  const b = (text) => brandText(text, env);
  const brandResult = (r) => (internal && r?.isError ? { ...r, content: r.content.map((c) => (c.type === "text" ? { ...c, text: b(c.text) } : c)) } : r);
  const tool = (name, { __secrets, ...rawDef }, handler) => {
    // Örnek Workspace: the DeployVera feedback channel does not exist on-prem.
    if (internal && name === "report_to_deployvera") return undefined;
    // Directories (e.g. claude.ai) read the human name from annotations.title.
    const branded = internal ? { ...rawDef, title: b(rawDef.title), description: b(rawDef.description) } : rawDef;
    const def = { ...branded, annotations: { title: branded.title, ...(rawDef.annotations || {}) } };
    return server.registerTool(name, def, async (args) => {
      try {
        return await handler(args);
      } catch (error) {
        if (error instanceof ApiError && error.code === "APPROVAL_REQUIRED" && error.approval) return brandResult({ ...approvalPrompt(error.approval) });
        return brandResult(fail(error, __secrets?.(args) ?? []));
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

  tool("list_services", {
    title: "List services and project capacity",
    description:
      "Lists the user's own services (plans that host projects) with id, name, plan, status, app quota, apps used and free slots. Shared services are not included. Use the id as service_id for create_project. Ordering or upgrading a plan is not possible here; it is done in the DeployVera panel.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const { services } = await client.get("/services");
    const list = (Array.isArray(services) ? services : []).filter((svc) => svc?.id).map((svc) => {
      const quota = Number(svc.app_quota);
      const used = Number(svc.deployment_count ?? 0) || 0;
      const free = Number.isFinite(quota) ? Math.max(0, quota - used) : null;
      const usable = svc.status === "ACTIVE" && svc.payment_overdue !== true && (svc.plan_kind === undefined || svc.plan_kind === "CONTAINER");
      return {
        id: svc.id,
        name: pick(svc, "label", "name"),
        plan: pick(svc, "plan_name"),
        status: pick(svc, "status"),
        app_quota: Number.isFinite(quota) ? quota : null,
        apps_used: used,
        free_slots: free,
        can_create_project: usable && free !== null && free > 0,
      };
    });
    const canCreate = list.some((svc) => svc.can_create_project);
    return ok({
      count: list.length,
      services: list,
      ...(canCreate ? {} : { hint: b(`No service has free capacity for a new project. Buying or upgrading a plan is only possible in the DeployVera panel: ${PANEL_ORDER}`) }),
    });
  });

  tool("list_repositories", {
    title: "List repositories available to deploy",
    description:
      "Lists the Git repositories the user can deploy from their connected GitHub, GitLab and (where enabled) Gitea accounts, with provider, full name, URL, default branch and a private flag. Tokens and installation details are never included. Connecting a Git account is done in the DeployVera panel.",
    inputSchema: {
      search: z.string().min(1).max(100).optional().describe("Only repositories whose name contains this text."),
      limit: z.number().int().min(1).max(200).default(100).describe("Maximum repositories to return (max 200)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ search, limit = 100 }) => {
    const providers = [["github", "/github/repositories"], ["gitlab", "/gitlab/repositories"], ["gitea", "/gitea/repositories"]];
    const results = await Promise.allSettled(providers.map(([, path]) => client.get(path)));
    const status = {};
    let repos = [];
    results.forEach((r, i) => {
      const provider = providers[i][0];
      if (r.status === "fulfilled") {
        status[provider] = "ok";
        repos.push(...(Array.isArray(r.value.repositories) ? r.value.repositories : []).map((repo) => ({
          provider,
          full_name: repo.fullName ?? null,
          url: repo.htmlUrl ?? null,
          default_branch: repo.defaultBranch ?? null,
          private: repo.private === true,
        })));
        return;
      }
      const err = r.reason;
      // Token problems apply to every provider: surface them instead of an empty list.
      if (err instanceof ApiError && ["PAT_INVALID", "PAT_SCOPE_MISSING", "PAT_DISABLED", "AUTH_UNAVAILABLE", "AUTHORIZATION_UNAVAILABLE", "PAT_ROUTE_NOT_ALLOWED", "RATE_LIMITED"].includes(err.code)) throw err;
      if (!(err instanceof ApiError)) throw err;
      if (provider === "gitea" && ["INTERNAL_GIT_ACCESS_FORBIDDEN", "GITEA_NOT_CONFIGURED", "PAT_ROUTE_NOT_ALLOWED"].includes(err.code)) return; // not enabled for this account
      status[provider] = /NOT_CONNECTED|RECONNECT_REQUIRED|REAUTH_REQUIRED/.test(err.code ?? "") ? "not_connected" : "unavailable";
    });
    repos = repos.filter((repo) => repo.full_name && repo.url);
    if (search) repos = repos.filter((repo) => repo.full_name.toLowerCase().includes(search.toLowerCase()));
    const total = repos.length;
    return ok({
      count: Math.min(total, limit),
      ...(total > limit ? { truncated: true, total } : {}),
      providers: status,
      repositories: repos.slice(0, limit),
      ...(Object.values(status).includes("not_connected") ? { hint: b("A provider marked not_connected has no linked account; the user connects it in the DeployVera panel. Public repositories can still be used with source \"public\".") } : {}),
    });
  });

  tool("check_domain", {
    title: "Check a project's custom domain",
    description:
      "Shows whether a custom domain is attached to a project and, with live DNS lookups, whether each of its names currently points to the project. HTTPS certificates are issued automatically and their state is not reported separately. Changes nothing.",
    inputSchema: { project_id: projectId },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ project_id }) => {
    const id = enc(project_id);
    const { deployment } = await client.get(`/deployments/${id}`);
    const domain = pick(deployment, "custom_domain", "customDomain");
    if (!domain) {
      return ok({ attached: false, live_url: liveUrl(deployment ?? {}), next: "No custom domain is attached. Call start_domain_verification with the domain, create the DNS records, then call set_domain." });
    }
    const res = await client.post(`/domains/connections/${id}/check`);
    const names = (Array.isArray(res.checks) ? res.checks : []).map((c) => ({ hostname: c.hostname ?? null, points_to_project: c.pointsToTarget === true }));
    const allPointing = names.length > 0 && names.every((n) => n.points_to_project);
    return ok({
      attached: true,
      domain: res.hostname ?? domain,
      names,
      dns_ok: allPointing,
      checked_at: res.checkedAt ?? null,
      next: allPointing
        ? "DNS points to the project. HTTPS is issued automatically; if the site does not load over HTTPS yet, wait a few minutes and check again."
        : "At least one name does not point to the project yet. Check its CNAME/A record at the DNS provider and wait for propagation, then check again.",
    });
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
      "Creates or updates up to 200 environment variables. Values are stored but never returned. build_time marks variables needed during the build. With apply=true the app restarts to load runtime values; build-time changes take effect on the next deploy. Overwriting a variable that already exists needs the user's approval in the browser (like delete_env_var): without an approved approval_id it returns an approval link and approval_id instead of writing. Adding only new variables needs no approval unless the connection asks for approval on every deploy; apply=true then also needs it and, if not yet approved, the variables are saved and you should call deploy instead.",
    inputSchema: {
      project_id: projectId,
      vars: z.record(z.string(), z.string()).describe("Map of KEY to value."),
      build_time: z.boolean().optional().describe("Mark all given variables as build-time."),
      apply: z.boolean().default(false).describe("Restart the app now so runtime variables take effect."),
      approval_id: approvalId,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    __secrets: (args) => Object.values(args?.vars ?? {}),
  }, async ({ project_id, vars, build_time, apply = false, approval_id }) => {
    const entries = Object.entries(vars);
    if (entries.length === 0) throw new ApiError("vars is empty.", { code: "ENV_EMPTY" });
    if (entries.length > 200) throw new ApiError("At most 200 variables per call.", { code: "ENV_TOO_MANY" });
    const bad = entries.map(([k]) => k).filter((k) => !ENV_KEY.test(k));
    if (bad.length) throw new ApiError(`Invalid variable name(s): ${bad.slice(0, 5).join(", ")}. Use letters, digits and underscore; do not start with a digit.`, { code: "ENV_KEY_INVALID" });
    const res = await client.post(`/deployments/${enc(project_id)}/envs/bulk`, {
      vars: entries.map(([key, value]) => ({ key, value, ...(build_time !== undefined ? { buildTime: build_time } : {}) })),
    }, approvalHeaders(approval_id));
    const applyMode = res.applyMode ?? null;
    let applied = false;
    let note;
    if (apply && applyMode === "REBUILD") {
      note = "These variables need a rebuild, not a restart. Call deploy to apply them.";
    } else if (apply) {
      try {
        await client.post(`/deployments/${enc(project_id)}/envs/apply`);
        applied = true;
        note = "Restart triggered; call get_build with wait_seconds to follow it.";
      } catch (error) {
        // Onay isteyen bağlantıda yeniden başlatma dağıtımla aynı kurala bağlıdır; değişkenler kaydedildi.
        if (!(error instanceof ApiError && error.code === "APPROVAL_REQUIRED")) throw error;
        note = "Saved. Restarting needs the user's approval on this connection: call deploy (it returns an approval link) for the variables to take effect.";
      }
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
    title: "Roll back to the previous known-good build",
    description:
      "Redeploys the stored image of the previous successful build (the one before the live version) without rebuilding, replacing the live version with zero downtime. Omit build_id to use that default; pass a build_id from the build history to pick another build whose image is still stored. Fails with ROLLBACK_IMAGE_UNAVAILABLE when that image is no longer stored. Requires the user's approval in the browser: without an approved approval_id it returns an approval link and approval_id instead of rolling back.",
    inputSchema: { project_id: projectId, build_id: buildId.optional().describe("Optional. Build id from the build history; omit for the previous successful build."), approval_id: approvalId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ project_id, build_id, approval_id }) => {
    const res = await client.post(`/deployments/${enc(project_id)}/builds/${enc(build_id || "previous")}/rollback`, {}, approvalHeaders(approval_id));
    return ok({ triggered: true, project_status: res.deployment?.status ?? null, next: "Call get_build with wait_seconds=120 (no build_id) to follow the rollback." });
  });

  tool("create_project", {
    title: "Create a project from a Git repository",
    description:
      "Creates a new project in one of the user's own services from a Git repository (one listed by list_repositories, or a public https URL) and starts its first build. Uses a free app slot of the service; the plan's quota and free-plan rules apply. Environment variables are not accepted here: set them afterwards with set_env_vars, then deploy. Buying or upgrading a plan is only possible in the DeployVera panel. Requires the user's approval in the browser: without an approved approval_id it returns an approval link and approval_id instead of creating.",
    inputSchema: {
      service_id: serviceId,
      repo_url: z.string().regex(/^https:\/\/[^\s?#@]{4,280}$/, "https repository URL without credentials or query, e.g. https://github.com/owner/repo").describe("Repository URL from list_repositories, or a public https repository URL."),
      source: z.enum(["public", "github", "gitlab", "gitea"]).default("public").describe("Provider of the repository as shown by list_repositories; \"public\" for a public repository that is not from the user's connected accounts."),
      branch: z.string().max(100).regex(BRANCH, "Valid git branch name").describe("Branch to deploy, e.g. the default_branch from list_repositories."),
      name: z.string().min(1).max(80).optional().describe("Project name (defaults to the repository name)."),
      port: z.number().int().min(1).max(65535).optional().describe("Port the app listens on (default 3000)."),
      build_method: z.enum(["nixpacks", "railpack", "dockerfile", "static"]).optional().describe("Build method (default nixpacks)."),
      root_directory: z.string().min(1).max(200).optional().describe("Directory of the app inside the repository (monorepo), e.g. /apps/web."),
      dockerfile_location: z.string().min(1).max(200).optional().describe("Dockerfile path, only with build_method dockerfile."),
      approval_id: approvalId,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ service_id, repo_url, source = "public", branch, name, port, build_method, root_directory, dockerfile_location, approval_id }) => {
    const body = {
      repoUrl: repo_url,
      source,
      branch,
      ...(name !== undefined ? { name } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(build_method !== undefined ? { buildPack: build_method } : {}),
      ...(root_directory !== undefined ? { baseDirectory: root_directory } : {}),
      ...(dockerfile_location !== undefined ? { dockerfileLocation: dockerfile_location } : {}),
    };
    const res = await client.post(`/services/${enc(service_id)}/deployments`, body, approvalHeaders(approval_id));
    const project = res.deployment ? compactProject(res.deployment) : null;
    return ok({
      created: true,
      project,
      build_started: res.buildStarted === true,
      ...(res.buildStartError ? { build_start_error: String(res.buildStartError).slice(0, 300) } : {}),
      next: res.buildStarted === true
        ? "The first build is running. If the app needs environment variables, call set_env_vars (with project_id) and then deploy; otherwise call get_build with wait_seconds=120 to follow it."
        : "The project exists but its first build has not started. Call set_env_vars if needed, then deploy and get_build with wait_seconds=120.",
    });
  });

  tool("start_domain_verification", {
    title: "Start custom domain verification",
    description:
      "Starts ownership verification for a custom domain on a project and returns the exact DNS records the user must create at their DNS provider: a TXT ownership challenge plus the CNAME/A records that point the domain to the project. It changes no live routing and cannot edit DNS itself. After the records exist and have propagated, call set_domain.",
    inputSchema: { project_id: projectId, domain: domainName, include_www: includeWww },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ project_id, domain, include_www }) => {
    const res = await client.post(`/deployments/${enc(project_id)}/domain/verification`, {
      domain,
      ...(include_www !== undefined ? { includeWww: include_www } : {}),
    });
    const v = res.verification ?? {};
    const records = (Array.isArray(v.records) ? v.records : []).map((r) => ({
      type: r.type ?? null, name: r.name ?? null, value: r.value ?? null, purpose: r.purpose ?? null,
    }));
    if (v.alreadyVerified) {
      return ok({ domain: v.domain ?? domain, already_attached: true, next: "This domain is already attached to the project. Call check_domain to see its DNS status." });
    }
    const minutes = Number(v.expiresInSeconds) > 0 ? Math.round(Number(v.expiresInSeconds) / 60) : null;
    return ok({
      domain: v.domain ?? domain,
      include_www: v.includeWww ?? null,
      hostnames: Array.isArray(v.hostnames) ? v.hostnames : [],
      ownership_inherited: v.ownershipInherited === true,
      dns_records: records,
      ...(minutes ? { challenge_valid_minutes: minutes } : {}),
      next: `Ask the user to create these DNS records at their DNS provider (this tool cannot change DNS). DNS can take a few minutes to propagate${minutes ? `; the TXT challenge stays valid for about ${minutes} minutes` : ""}. Then call set_domain with the same domain${v.includeWww !== undefined ? ` and include_www=${v.includeWww}` : ""}.`,
    });
  });

  tool("set_domain", {
    title: "Attach a verified custom domain",
    description:
      "Attaches a custom domain to a project once its DNS records (from start_domain_verification) are verified; this changes the project's live routing. If DNS is not verified yet it returns an error to retry after propagation. Requires the user's approval in the browser: without an approved approval_id it returns an approval link and approval_id instead of attaching.",
    inputSchema: { project_id: projectId, domain: domainName, include_www: includeWww, approval_id: approvalId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ project_id, domain, include_www, approval_id }) => {
    const res = await client.patch(`/deployments/${enc(project_id)}/domain`, {
      domain,
      ...(include_www !== undefined ? { includeWww: include_www } : {}),
    }, approvalHeaders(approval_id));
    const dep = res.deployment ?? {};
    return ok({
      attached: true,
      domain: dep.custom_domain ?? domain,
      include_www: dep.custom_domain_www ?? null,
      live_url: liveUrl(dep),
      next: "Call check_domain to confirm the DNS records. HTTPS certificates are issued automatically once the domain points to the project; this can take a few minutes.",
    });
  });

  tool("remove_domain", {
    title: "Remove a custom domain",
    description:
      "Detaches the project's custom domain so it is served only on its DeployVera address again; this changes live routing. DNS records at the user's provider are not touched. Requires the user's approval in the browser: without an approved approval_id it returns an approval link and approval_id instead of removing.",
    inputSchema: { project_id: projectId, approval_id: approvalId },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ project_id, approval_id }) => {
    const res = await client.delete(`/deployments/${enc(project_id)}/domain`, approvalHeaders(approval_id));
    return ok({ removed: true, live_url: liveUrl(res.deployment ?? {}), note: b("The user may delete the DNS records at their provider; they no longer point to anything on DeployVera.") });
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

  tool("report_to_deployvera", {
    title: "Report feedback to DeployVera",
    description:
      "Sends product feedback to the DeployVera team as a labelled `mcp-feedback` item in the signed-in user's support inbox. " +
      "WHEN: you hit a bug or confusing/failed DeployVera tool behaviour (friction), a missing or wrong documentation piece, or you have a concrete improvement idea or feature request (praise is welcome too). " +
      "CONSENT FIRST: tell the user what you intend to send (one or two sentences) and call this tool ONLY after the user agrees; never send feedback silently or repeatedly for the same problem. " +
      "NEVER include secrets, tokens, passwords, environment variable values, private source code, e-mail addresses or other personal data: describe the problem in your own words. The tool also masks obvious secret patterns and e-mail addresses, but reports should not depend on that. " +
      "Duplicate reports (same summary within 24 hours) are merged, and each user may send at most 5 per hour and 20 per day. Requires the separate support permission. Do not claim the issue was fixed; the team reviews it.",
    inputSchema: {
      kind: z.enum(["bug", "friction", "suggestion", "docs_gap", "feature_request", "praise"]).describe("bug = something is broken; friction = works but was confusing or slow; suggestion = improvement idea; docs_gap = missing/wrong documentation; feature_request = a capability that does not exist; praise = what worked well."),
      severity: z.enum(["low", "medium", "high"]).default("low").describe("Impact on the user's goal: high = blocked or data/deploy at risk, medium = significant detour, low = minor."),
      summary: z.string().trim().min(3).max(140).describe("One-line summary (max 140 characters)."),
      details: z.string().trim().min(10).max(4000).describe("What happened or what should improve, with enough context to act. No secrets or personal data."),
      tool_name: z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,60}$/, "Tool name such as deploy.").optional().describe("DeployVera MCP tool involved, e.g. deploy."),
      error_code: z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,80}$/, "Error code such as BUILD_FAILED.").optional().describe("Error code returned by the tool, if any."),
      what_was_tried: z.string().trim().max(2000).optional().describe("What was already tried or the steps that reproduce it."),
      suggestion: z.string().trim().max(2000).optional().describe("Concrete suggestion for improvement."),
      client: z.string().trim().max(60).optional().describe("Your AI client, e.g. Claude, ChatGPT, Cursor."),
      can_follow_up: z.boolean().optional().describe("True if the user agrees to be asked follow-up questions."),
      project_id: projectId.optional().describe("Optional project UUID from list_projects when the report concerns one project."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ kind, severity = "low", summary, details, tool_name, error_code, what_was_tried, suggestion, client: aiClient, can_follow_up, project_id }) => {
    const result = await client.post("/mcp-feedback", {
      kind,
      severity,
      summary: redactFeedback(summary),
      details: redactFeedback(details),
      ...(tool_name ? { tool_name } : {}),
      ...(error_code ? { error_code } : {}),
      ...(what_was_tried ? { what_was_tried: redactFeedback(what_was_tried) } : {}),
      ...(suggestion ? { suggestion: redactFeedback(suggestion) } : {}),
      ...(aiClient ? { client: aiClient } : {}),
      can_follow_up: can_follow_up === true,
      ...(project_id ? { project_id } : {}),
    });
    const ticketId = result.ticket?.id;
    return ok({
      status: result.duplicate ? "duplicate" : "created",
      ticket_id: ticketId ?? null,
      ticket_url: ticketId ? `https://deployvera.com/clientarea/support/${encodeURIComponent(ticketId)}` : "https://deployvera.com/clientarea/support",
      note: result.duplicate
        ? "The same report was already sent in the last 24 hours, so nothing new was created."
        : "The feedback was added to the user's support inbox with the mcp-feedback label. Do not claim it was fixed; the DeployVera team will review it.",
    });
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

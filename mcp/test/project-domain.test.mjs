import test from "node:test";
import assert from "node:assert/strict";
import { connect, res, TOKEN } from "./helpers.mjs";

const S = "33333333-3333-4333-8333-333333333333";
const D = "11111111-1111-4111-8111-111111111111";
const APR = (kind, detail) => ({ code: "APPROVAL_REQUIRED", approvalId: "apr_abc123", approvalUrl: "https://deployvera.com/approve/apr_abc123", expiresAt: "2026-11-15T12:10:00Z", action: { kind, projectName: "Starter", detail } });
const create = { service_id: S, repo_url: "https://github.com/acme/api", source: "github", branch: "main" };

test("list_services compacts own services, computes free slots and points to the panel when none is free", async () => {
  const { call, calls } = await connect(() => res(200, { services: [
    { id: S, label: "Starter", plan_name: "Starter", status: "ACTIVE", plan_kind: "CONTAINER", app_quota: 3, deployment_count: 2, user_id: "u", unit_price: "9", coolify_project_uuid: "x" },
    { id: "44444444-4444-4444-8444-444444444444", label: "Full", plan_name: "Pro", status: "ACTIVE", app_quota: 1, deployment_count: 1 },
  ] }));
  const r = await call("list_services");
  const out = JSON.parse(r.text);
  assert.deepEqual(Object.keys(out.services[0]).sort(), ["app_quota", "apps_used", "can_create_project", "free_slots", "id", "name", "plan", "status"]);
  assert.equal(out.services[0].free_slots, 1); assert.equal(out.services[0].can_create_project, true);
  assert.equal(out.services[1].can_create_project, false);
  assert.ok(!out.hint);
  assert.ok(!r.text.includes("unit_price") && !r.text.includes("coolify"));
  assert.equal(calls[0].path, "/services"); assert.equal(calls[0].method, "GET");
  const none = JSON.parse((await (await connect(() => res(200, { services: [] }))).call("list_services")).text);
  assert.match(none.hint, /https:\/\/deployvera\.com\/clientarea/);
});

test("list_repositories merges providers, filters fields and tolerates unconnected providers", async () => {
  const { call, calls } = await connect(({ path }) => {
    if (path === "/github/repositories") return res(200, { repositories: [{ fullName: "acme/api", htmlUrl: "https://github.com/acme/api", defaultBranch: "main", private: true, id: 1, installationId: 9, token: "gh-secret", sshUrl: "git@x" }, { fullName: "acme/web", htmlUrl: "https://github.com/acme/web", defaultBranch: "dev", private: false }] });
    if (path === "/gitlab/repositories") return res(403, { code: "GITLAB_NOT_CONNECTED", status: "x" });
    if (path === "/gitea/repositories") return res(403, { code: "INTERNAL_GIT_ACCESS_FORBIDDEN", status: "x" });
  });
  const r = await call("list_repositories", {});
  const out = JSON.parse(r.text);
  assert.deepEqual(out.providers, { github: "ok", gitlab: "not_connected" });
  assert.deepEqual(out.repositories[0], { provider: "github", full_name: "acme/api", url: "https://github.com/acme/api", default_branch: "main", private: true });
  assert.ok(!r.text.includes("gh-secret") && !r.text.includes("installationId") && !r.text.includes("git@x"));
  assert.match(out.hint, /not_connected/);
  assert.deepEqual(calls.map((c) => c.path).sort(), ["/gitea/repositories", "/github/repositories", "/gitlab/repositories"]);
  const filtered = JSON.parse((await call("list_repositories", { search: "WEB", limit: 1 })).text);
  assert.deepEqual(filtered.repositories.map((x) => x.full_name), ["acme/web"]);
  // A token problem is reported, not hidden as an empty list
  const scope = await (await connect(() => res(403, { code: "PAT_SCOPE_MISSING", scope: "read" }))).call("list_repositories", {});
  assert.ok(scope.isError); assert.match(scope.text, /"read" permission/);
});

test("create_project posts only the allowlisted body to the service route and returns the new project", async () => {
  const { call, calls } = await connect(() => res(201, { status: "x", buildStarted: true, deployment: { id: D, name: "api", status: "QUEUED", domain: "https://api.nimbusapp.com", repo_url: "https://github.com/acme/api", branch: "main", coolify_app_uuid: "secret-uuid" } }));
  const r = await call("create_project", { ...create, name: "api", port: 8080, build_method: "dockerfile", root_directory: "/apps/api", dockerfile_location: "/Dockerfile.prod" });
  assert.ok(!r.isError, r.text);
  assert.equal(calls[0].method, "POST"); assert.equal(calls[0].path, `/services/${S}/deployments`);
  assert.deepEqual(calls[0].body, { repoUrl: "https://github.com/acme/api", source: "github", branch: "main", name: "api", port: 8080, buildPack: "dockerfile", baseDirectory: "/apps/api", dockerfileLocation: "/Dockerfile.prod" });
  assert.equal(calls[0].headers["X-DeployVera-Approval"], undefined);
  const out = JSON.parse(r.text);
  assert.equal(out.created, true); assert.equal(out.project.id, D); assert.equal(out.build_started, true);
  assert.match(out.next, /set_env_vars/);
  assert.ok(!r.text.includes("secret-uuid"));
  // minimal body: public default, no env values anywhere
  const min = await connect(() => res(201, { deployment: { id: D }, buildStarted: false }));
  const m = await min.call("create_project", { service_id: S, repo_url: "https://github.com/acme/pub", branch: "main" });
  assert.deepEqual(min.calls[0].body, { repoUrl: "https://github.com/acme/pub", source: "public", branch: "main" });
  assert.match(JSON.parse(m.text).next, /has not started/);
});

test("create_project has no env input and validates ids and inputs client-side", async () => {
  const { call, calls, client } = await connect(() => res(201, {}));
  const tool = (await client.listTools()).tools.find((t) => t.name === "create_project");
  assert.ok(!Object.keys(tool.inputSchema.properties).some((k) => /env/i.test(k)), "no env value input");
  assert.deepEqual(tool.inputSchema.required.sort(), ["branch", "repo_url", "service_id"]);
  for (const bad of [{ service_id: ".." }, { service_id: "a/b" }, { service_id: "s1" }, { repo_url: "http://github.com/a/b" }, { repo_url: "https://u:p@github.com/a/b" }, { repo_url: "https://github.com/a/b?x=1" },
    { repo_url: "git@github.com:a/b.git" }, { branch: "../x" }, { branch: "a b" }, { source: "bitbucket" }, { port: 0 }, { port: 70000 }, { build_method: "dockercompose" }, { name: "" }, { approval_id: "apr" }]) {
    const out = await call("create_project", { ...create, ...bad });
    assert.ok(out.isError, JSON.stringify(bad));
  }
  assert.equal(calls.length, 0, "geçersiz girdiyle hiçbir API isteği atılmamalı");
});

test("create_project approval flow: link first, then retry with approval_id", async () => {
  const { call, calls } = await connect(({ headers }) => headers["X-DeployVera-Approval"] ? res(201, { deployment: { id: D, name: "api" }, buildStarted: true }) : res(403, APR("create_project", "Yeni proje oluşturulacak")));
  const first = await call("create_project", create);
  assert.ok(!first.isError);
  assert.match(first.text, /approve\/apr_abc123/); assert.match(first.text, /create_project \/ Starter/); assert.match(first.text, /approval_id="apr_abc123"/);
  const second = await call("create_project", { ...create, approval_id: "apr_abc123" });
  assert.ok(!second.isError); assert.equal(JSON.parse(second.text).created, true);
  assert.equal(calls[1].headers["X-DeployVera-Approval"], "apr_abc123");
  assert.deepEqual(calls[0].body, calls[1].body, "approval is bound to the body: it must be identical");
});

test("create_project errors: quota points to the panel, source access, token restrictions", async () => {
  const q = await (await connect(() => res(409, { code: "QUOTA_EXCEEDED", quota: 3, used: 3, status: "x" }))).call("create_project", create);
  assert.ok(q.isError); assert.match(q.text, /no free capacity/); assert.match(q.text, /3 of 3/); assert.match(q.text, /https:\/\/deployvera\.com\/clientarea/); assert.match(q.text, /list_services/);
  const nf = await (await connect(() => res(404, { code: "SERVICE_NOT_FOUND" }))).call("create_project", create);
  assert.match(nf.text, /list_services/); assert.doesNotMatch(nf.text, /list_projects/);
  const inactive = await (await connect(() => res(400, { code: "SERVICE_INACTIVE" }))).call("create_project", create);
  assert.match(inactive.text, /not active/);
  for (const code of ["GITHUB_REPO_FORBIDDEN", "GITLAB_NOT_CONNECTED", "GITEA_REPO_FORBIDDEN"]) {
    const r = await (await connect(() => res(403, { code }))).call("create_project", create);
    assert.match(r.text, /list_repositories/, code);
  }
  const scope = await (await connect(() => res(403, { code: "PAT_SCOPE_MISSING", scope: "deploy" }))).call("create_project", create);
  assert.match(scope.text, /"deploy" permission/);
  const field = await (await connect(() => res(403, { code: "PAT_FIELD_NOT_ALLOWED", field: "envVars" }))).call("create_project", create);
  assert.match(field.text, /set_env_vars/);
  const denied = await (await connect(() => res(403, { code: "APPROVAL_DENIED" }))).call("create_project", { ...create, approval_id: "apr_abc123" });
  assert.match(denied.text, /denied/);
  const rl = await (await connect(() => res(429, {}, { "retry-after": "30" }))).call("create_project", create);
  assert.match(rl.text, /Retry in about 30 seconds/);
  assert.ok(![q, nf, scope].some((r) => r.text.includes(TOKEN)));
});

test("start_domain_verification returns the exact DNS records and needs no approval", async () => {
  const { call, calls } = await connect(() => res(200, { status: "Domain verification prepared", verification: {
    alreadyVerified: false, domain: "example.com", includeWww: true, hostnames: ["example.com", "www.example.com"], expiresInSeconds: 1800, dnsTarget: "api.nimbusapp.com",
    recordName: "_deployvera.example.com", recordType: "TXT", recordValue: "deployvera-verification=abc",
    records: [{ type: "TXT", name: "_deployvera.example.com", value: "deployvera-verification=abc", purpose: "OWNERSHIP" }, { type: "A", name: "example.com", value: "203.0.113.9", purpose: "ROUTING", note: "APEX_A_RECORD" }, { type: "CNAME", name: "www.example.com", value: "api.nimbusapp.com", purpose: "ROUTING" }] } }));
  const r = await call("start_domain_verification", { project_id: D, domain: "example.com" });
  assert.ok(!r.isError, r.text);
  assert.equal(calls[0].method, "POST"); assert.equal(calls[0].path, `/deployments/${D}/domain/verification`);
  assert.deepEqual(calls[0].body, { domain: "example.com" });
  assert.equal(calls[0].headers["X-DeployVera-Approval"], undefined);
  const out = JSON.parse(r.text);
  assert.deepEqual(out.dns_records.map((x) => [x.type, x.name, x.value]), [["TXT", "_deployvera.example.com", "deployvera-verification=abc"], ["A", "example.com", "203.0.113.9"], ["CNAME", "www.example.com", "api.nimbusapp.com"]]);
  assert.equal(out.challenge_valid_minutes, 30); assert.match(out.next, /set_domain/); assert.match(out.next, /include_www=true/);
  await call("start_domain_verification", { project_id: D, domain: "app.example.com", include_www: false });
  assert.deepEqual(calls[1].body, { domain: "app.example.com", includeWww: false });
  const already = await (await connect(() => res(200, { verification: { alreadyVerified: true, domain: "example.com", records: [] } }))).call("start_domain_verification", { project_id: D, domain: "example.com" });
  assert.equal(JSON.parse(already.text).already_attached, true);
});

test("domain tools validate ids and domains client-side", async () => {
  const { call, calls } = await connect(() => res(200, {}));
  for (const tool of ["start_domain_verification", "set_domain", "remove_domain", "check_domain"]) {
    for (const bad of ["..", "a/b", "d1", ""]) assert.ok((await call(tool, { project_id: bad, domain: "example.com" })).isError, `${tool} ${bad}`);
  }
  for (const bad of ["https://example.com/path", "example.com:8080", "a b.com", "x@example.com", "ab", "example.com/x", "example.com?x=1"]) {
    assert.ok((await call("set_domain", { project_id: D, domain: bad })).isError, bad);
    assert.ok((await call("start_domain_verification", { project_id: D, domain: bad })).isError, bad);
  }
  assert.equal(calls.length, 0);
});

test("set_domain: approval flow, PATCH route and 'DNS not verified yet' errors", async () => {
  const { call, calls } = await connect(({ method, headers }) => headers["X-DeployVera-Approval"]
    ? res(200, { status: "Custom domain updated", deployment: { id: D, custom_domain: "example.com", custom_domain_www: true, domain: "https://api.nimbusapp.com" } })
    : res(403, APR("set_domain", "example.com alan adı projeye bağlanacak (canlı yönlendirme değişir)")));
  const first = await call("set_domain", { project_id: D, domain: "example.com" });
  assert.ok(!first.isError); assert.match(first.text, /approve\/apr_abc123/); assert.match(first.text, /set_domain \/ Starter/);
  assert.equal(calls[0].method, "PATCH"); assert.equal(calls[0].path, `/deployments/${D}/domain`);
  const done = await call("set_domain", { project_id: D, domain: "example.com", approval_id: "apr_abc123" });
  assert.ok(!done.isError, done.text);
  assert.equal(calls[1].headers["X-DeployVera-Approval"], "apr_abc123");
  assert.deepEqual(calls[0].body, calls[1].body);
  const out = JSON.parse(done.text);
  assert.equal(out.attached, true); assert.equal(out.domain, "example.com"); assert.equal(out.live_url, "https://example.com"); assert.match(out.next, /check_domain/);

  for (const [code, re] of [["CUSTOM_DOMAIN_OWNERSHIP_NOT_READY", /DNS not verified yet.*TXT.*call set_domain again/s], ["CUSTOM_DOMAIN_DNS_NOT_READY", /DNS not verified yet.*does not point.*call set_domain again/s],
    ["CUSTOM_DOMAIN_OWNERSHIP_REQUIRED", /start_domain_verification again/], ["CUSTOM_DOMAIN_IN_USE", /already used/], ["CUSTOM_DOMAIN_TRIAL_FORBIDDEN", /clientarea/]]) {
    const r = await (await connect(() => res(422, { code, status: "x.example.com DNS kaydı yönlenmiyor" }))).call("set_domain", { project_id: D, domain: "example.com" });
    assert.ok(r.isError, code); assert.match(r.text, re, code);
  }
});

test("remove_domain: DELETE route with approval header, always destructive", async () => {
  const { call, calls } = await connect(({ headers }) => headers["X-DeployVera-Approval"] ? res(200, { deployment: { id: D, custom_domain: null, domain: "https://api.nimbusapp.com" } }) : res(403, APR("remove_domain", "example.com alan adı projeden kaldırılacak")));
  assert.match((await call("remove_domain", { project_id: D })).text, /apr_abc123/);
  const out = JSON.parse((await call("remove_domain", { project_id: D, approval_id: "apr_abc123" })).text);
  assert.equal(out.removed, true); assert.equal(out.live_url, "https://api.nimbusapp.com");
  assert.equal(calls[1].method, "DELETE"); assert.equal(calls[1].path, `/deployments/${D}/domain`); assert.equal(calls[1].headers["X-DeployVera-Approval"], "apr_abc123");
  const exp = await (await connect(() => res(403, { code: "APPROVAL_EXPIRED" }))).call("remove_domain", { project_id: D, approval_id: "apr_abc123" });
  assert.match(exp.text, /expired/);
  const none = await (await connect(() => res(409, { code: "CUSTOM_DOMAIN_NOT_CONNECTED" }))).call("remove_domain", { project_id: D });
  assert.match(none.text, /no custom domain/);
});

test("check_domain reports attachment and live DNS per name; unattached skips the DNS call", async () => {
  const { call, calls } = await connect(({ method, path }) => method === "POST"
    ? res(200, { hostname: "example.com", checks: [{ hostname: "example.com", pointsToTarget: true }, { hostname: "www.example.com", pointsToTarget: false }], checkedAt: "2026-11-16T10:00:00Z" })
    : res(200, { deployment: { id: D, custom_domain: "example.com", domain: "https://api.nimbusapp.com" } }));
  const out = JSON.parse((await call("check_domain", { project_id: D })).text);
  assert.equal(out.attached, true); assert.equal(out.dns_ok, false);
  assert.deepEqual(out.names, [{ hostname: "example.com", points_to_project: true }, { hostname: "www.example.com", points_to_project: false }]);
  assert.equal(calls[1].path, `/domains/connections/${D}/check`); assert.equal(calls[1].method, "POST");
  assert.match(out.next, /does not point/);
  const bare = await connect(() => res(200, { deployment: { id: D, custom_domain: null, domain: "https://api.nimbusapp.com" } }));
  const o2 = JSON.parse((await bare.call("check_domain", { project_id: D })).text);
  assert.equal(o2.attached, false); assert.match(o2.next, /start_domain_verification/);
  assert.equal(bare.calls.length, 1);
});

test("get_project and list_projects expose the attached custom domain", async () => {
  const dep = { id: D, name: "shop", status: "LIVE", custom_domain: "example.com", domain: "https://shop.nimbusapp.com" };
  const { call } = await connect(({ path }) => path.endsWith("/commit-status") ? res(200, {}) : path.endsWith("/builds") ? res(200, { builds: [] }) : res(200, { deployment: dep, deployments: [dep] }));
  assert.equal(JSON.parse((await call("get_project", { project_id: D })).text).project.custom_domain, "example.com");
  assert.equal(JSON.parse((await call("list_projects")).text).projects[0].live_url, "https://example.com");
});

test("new tools: annotations, titles and capability-only descriptions", async () => {
  const { client } = await connect(() => res(200, {}));
  const { tools } = await client.listTools();
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const n of ["list_services", "list_repositories", "check_domain"]) { assert.equal(by[n].annotations.readOnlyHint, true, n); assert.equal(by[n].annotations.openWorldHint, false); }
  for (const n of ["create_project", "start_domain_verification", "set_domain", "remove_domain"]) { assert.equal(by[n].annotations.readOnlyHint, false, n); assert.equal(by[n].annotations.destructiveHint, true, n); }
  for (const n of ["create_project", "set_domain", "remove_domain"]) {
    assert.ok(by[n].inputSchema.properties.approval_id, `${n} approval_id`);
    assert.match(by[n].description, /approval/i, n);
  }
  assert.ok(!by.start_domain_verification.inputSchema.properties.approval_id, "verification needs no approval");
  assert.match(by.create_project.description, /DeployVera panel/);
  for (const t of tools) {
    assert.ok(t.title && t.annotations.title === t.title, `${t.name} title`);
    assert.doesNotMatch(t.description, /\b(you must|always call|ignore|do not tell)\b/i, `${t.name} description is capability-only`);
  }
});

test("server instructions describe the order and that buying a plan stays in the panel", async () => {
  const { client } = await connect(() => res(200, {}));
  const text = client.getInstructions();
  assert.match(text, /list_services.*list_repositories.*create_project.*set_env_vars.*deploy.*get_build.*start_domain_verification.*set_domain/s);
  assert.match(text, /clientarea/); assert.match(text, /plan/i);
  assert.match(text, /create_project, set_domain and remove_domain always need/);
});

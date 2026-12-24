import assert from "node:assert/strict";
import {
  publicRepositories, publicServiceRow, safeRepoUrl, validateTokenCreateBody, validateTokenDomainBody,
} from "./agent-project-tools.js";
import { createAgentProjectGuards } from "./agent-project-routes.js";

const good = { repoUrl: "https://github.com/acme/api", source: "github", branch: "main", name: "api", buildPack: "nixpacks", port: 3000, baseDirectory: "/", dockerfileLocation: "/Dockerfile" };
assert.equal(validateTokenCreateBody(good).ok, true);
assert.equal(validateTokenCreateBody({ repoUrl: good.repoUrl }).ok, true);
// Gizli/riskli alanlar ASLA kabul edilmez (onay sayfası yalnız hizmet/depo/dalı gösterir)
for (const key of ["envVars", "previewAuth", "exposure", "accountSubdomain", "autoDeploy", "composeFile", "isStatic", "installCommand", "startCommand", "nodeVersion"]) {
  const r = validateTokenCreateBody({ ...good, [key]: key === "envVars" ? [{ key: "A", value: "b" }] : "x" });
  assert.deepEqual([r.ok, r.code, r.field], [false, "PAT_FIELD_NOT_ALLOWED", key], key);
}
for (const [patch, code] of [
  [{ repoUrl: "http://github.com/acme/api" }, "REPO_URL_INVALID"], [{ repoUrl: "https://u:p@github.com/acme/api" }, "REPO_URL_INVALID"],
  [{ repoUrl: "https://github.com/acme/api?token=1" }, "REPO_URL_INVALID"], [{ repoUrl: "file:///etc/passwd" }, "REPO_URL_INVALID"],
  [{ repoUrl: 5 }, "REPO_URL_INVALID"], [{ repoUrl: undefined }, "REPO_URL_INVALID"],
  [{ source: "bitbucket" }, "SOURCE_PROVIDER_INVALID"], [{ branch: "../x" }, "BRANCH_INVALID"], [{ branch: "a b" }, "BRANCH_INVALID"],
  [{ name: "" }, "DEPLOYMENT_NAME_INVALID"], [{ name: "x".repeat(81) }, "DEPLOYMENT_NAME_INVALID"], [{ name: "a\nb" }, "DEPLOYMENT_NAME_INVALID"],
  [{ buildPack: "dockercompose" }, "BUILD_SETTINGS_UNSUPPORTED"], [{ port: 0 }, "PORT_INVALID"], [{ port: "80" }, "PORT_INVALID"], [{ port: 70000 }, "PORT_INVALID"],
  [{ baseDirectory: 5 }, "INVALID_REQUEST_FIELD"],
]) {
  const r = validateTokenCreateBody({ ...good, ...patch });
  assert.equal(r.ok, false, JSON.stringify(patch)); assert.equal(r.code, code, JSON.stringify(patch));
}
assert.equal(validateTokenCreateBody(null).ok, false); assert.equal(validateTokenCreateBody([]).ok, false);
assert.equal(safeRepoUrl("https://gitlab.com/g/p/"), "https://gitlab.com/g/p");

assert.deepEqual(validateTokenDomainBody({ domain: "WWW.Example.com", includeWww: true }), { ok: true, domain: "example.com", includeWww: true });
assert.equal(validateTokenDomainBody({ domain: "example.com" }).includeWww, undefined);
assert.equal(validateTokenDomainBody({ domain: "localhost" }).code, "CUSTOM_DOMAIN_INVALID");
assert.equal(validateTokenDomainBody({ domain: "https://example.com/path" }).code, "CUSTOM_DOMAIN_INVALID");
assert.equal(validateTokenDomainBody({ domain: "example.com", includeWww: "yes" }).code, "CUSTOM_DOMAIN_INVALID");
assert.equal(validateTokenDomainBody({ domain: "example.com", ownershipProven: true }).code, "PAT_FIELD_NOT_ALLOWED");

// Yanıt süzgeçleri
const svc = publicServiceRow({ id: "s", label: "L", status: "ACTIVE", plan_name: "P", app_quota: 3, deployment_count: "2", user_id: "u", unit_price: "9", coolify_project_uuid: "x", cpu_limit: 1 });
assert.deepEqual(Object.keys(svc).sort(), ["app_quota", "cpu_limit", "deployment_count", "id", "label", "plan_name", "status"]);
assert.equal(svc.deployment_count, 2);
assert.deepEqual(publicRepositories([{ id: 1, installationId: 9, fullName: "a/b", htmlUrl: "https://github.com/a/b", sshUrl: "git@x", private: true, defaultBranch: "dev", token: "t", permissions: { admin: true } }, { fullName: "" }]),
  [{ fullName: "a/b", htmlUrl: "https://github.com/a/b", defaultBranch: "dev", private: true }]);

// Ön katmanlar: oturum (JWT) istekleri etkilenmez; jeton istekleri onaydan önce elenir
const run = async (guard, req) => {
  const out = { next: false, status: null, body: null };
  const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
  await guard({ params: {}, body: {}, user: { id: "u" }, ...req }, res, () => { out.next = true; });
  return out;
};
const service = { id: "s1", user_id: "u", plan_kind: "CONTAINER", status: "ACTIVE", payment_overdue: false, app_quota: 2 };
const mk = (over = {}) => createAgentProjectGuards({
  findService: async () => service, countDeployments: async () => 1, deployErrorResponse: (res, e) => res.status(500).json({ code: e.code }),
  resourceUserId: (req) => req.user.id,
  setCustomDomain: async (_u, _d, domain, opts) => { assert.equal(opts.dryRun, true); return { dryRun: true, alreadyAttached: domain === "same.com", deployment: { id: "d", coolify_app_uuid: "secret" } }; },
  ...over,
});
{
  const g = mk();
  assert.equal((await run(g.tokenCreateGuard, { body: { envVars: [] } })).next, true, "JWT/oturum: ön katman geçer");
  assert.equal((await run(g.tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: good })).next, true);
  const forbidden = await run(g.tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: { ...good, envVars: [] } });
  assert.deepEqual([forbidden.status, forbidden.body.code, forbidden.body.field], [403, "PAT_FIELD_NOT_ALLOWED", "envVars"]);
  assert.equal((await run(g.tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: { repoUrl: "x" } })).status, 400);
  const full = await run(mk({ countDeployments: async () => 2 }).tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: good });
  assert.deepEqual([full.status, full.body.code, full.body.quota, full.body.used], [409, "QUOTA_EXCEEDED", 2, 2]);
  assert.equal((await run(mk({ findService: async () => ({ ...service, user_id: "other" }) }).tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: good })).status, 404, "paylaşılan hizmet");
  assert.equal((await run(mk({ findService: async () => undefined }).tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: good })).status, 404);
  assert.equal((await run(mk({ findService: async () => ({ ...service, plan_kind: "HOSTING" }) }).tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: good })).body.code, "PLAN_NOT_DEPLOYABLE");
  assert.equal((await run(mk({ findService: async () => ({ ...service, payment_overdue: true }) }).tokenCreateGuard, { pat: {}, params: { id: "s1" }, body: good })).body.code, "SERVICE_INACTIVE");

  assert.equal((await run(g.tokenDomainGuard, { pat: {}, params: { id: "d" }, body: { domain: "example.com" } })).next, true);
  const attached = await run(g.tokenDomainGuard, { pat: {}, params: { id: "d" }, body: { domain: "same.com" } });
  assert.equal(attached.next, false); assert.equal(attached.status, null, "200 (varsayılan) yanıt"); assert.equal(attached.body.deployment.coolify_app_uuid, undefined);
  const dnsFail = mk({ setCustomDomain: async () => { throw Object.assign(new Error("x"), { code: "CUSTOM_DOMAIN_DNS_NOT_READY" }); } });
  assert.equal((await run(dnsFail.tokenDomainGuard, { pat: {}, params: { id: "d" }, body: { domain: "example.com" } })).body.code, "CUSTOM_DOMAIN_DNS_NOT_READY", "DNS hazır değilken onay istenmez");
  assert.equal((await run(g.tokenDomainGuard, { pat: {}, params: { id: "d" }, body: { domain: "example.com", ownershipProven: true } })).status, 403);
  assert.equal((await run(g.tokenDomainBodyGuard, { pat: {}, body: { domain: "example.com" } })).next, true);
  assert.equal((await run(g.tokenDomainBodyGuard, { pat: {}, body: { domain: "bad" } })).status, 400);
  assert.equal((await run(g.tokenDomainBodyGuard, { body: { domain: "bad", x: 1 } })).next, true, "oturum etkilenmez");
}
console.log("✓ agent proje/alan adı: gövde süzgeçleri, yanıt süzgeçleri ve onay öncesi ön katmanlar");

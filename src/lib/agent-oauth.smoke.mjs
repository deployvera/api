import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import {
  validateRedirectUri, redirectUriMatches, verifyPkce, pkceChallengeFor, isPrivateAddress, isCimdClientId,
  resolvePublicAddress, makeGuardedLookup, fetchClientMetadata, validateClientMetadata, narrowScopes, parseRequestedScopes,
  canonicalResource, resourceMatches, validateRegistration, knownClientFamily, fallbackClientName, DCR_FALLBACK_CLIENT_NAME, verifiedClientDomain, authorizationServerMetadata, generateAccessToken, parseOauthAccessToken,
  generateRefreshToken, parseRefreshToken, buildRedirect, hashSecret,
} from "./agent-oauth.js";
import {
  approvalFingerprint, approvalKindFor, verifyApproval, describeAction, resolveEnvKey, effectiveStatus,
} from "./agent-approvals.js";

// --- Yönlendirme adresi ---
for (const ok of ["https://app.example.com/cb", "http://127.0.0.1:5555/callback", "http://localhost:3000/cb", "http://[::1]:8080/cb",
  "cursor://anysphere.cursor-mcp/oauth/callback", "vscode://ms-vscode.mcp/cb", "com.example.app:/oauth2redirect"]) {
  assert.equal(validateRedirectUri(ok), true, ok);
}
for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "http://evil.example.com/cb", "https://a.example/cb#frag",
  "https://user:pw@a.example/cb", "", "not a uri", "http://127.0.0.1.evil.com/cb", "ftp://a.example/x", null, 5]) {
  assert.equal(validateRedirectUri(bad), false, String(bad));
}
assert.equal(redirectUriMatches(["https://a.example/cb"], "https://a.example/cb"), true);
assert.equal(redirectUriMatches(["https://a.example/cb"], "https://a.example/cb2"), false);
assert.equal(redirectUriMatches(["https://a.example/cb"], "https://a.example:8443/cb"), false);
assert.equal(redirectUriMatches(["http://127.0.0.1:1111/cb"], "http://127.0.0.1:54321/cb"), true, "loopback herhangi bir port");
assert.equal(redirectUriMatches(["http://127.0.0.1/cb"], "http://127.0.0.1:9/other"), false);
assert.equal(redirectUriMatches(["http://127.0.0.1/cb"], "http://localhost:9/cb"), false);
assert.equal(redirectUriMatches(["https://a.example:1/cb"], "https://a.example:2/cb"), false, "yalnız loopback portu serbest");
assert.equal(redirectUriMatches(["cursor://x/cb"], "cursor://x/cb"), true);
assert.equal(redirectUriMatches(["cursor://x/cb"], "cursor://y/cb"), false);

// --- PKCE ---
const verifier = "a".repeat(43);
assert.equal(verifyPkce(verifier, pkceChallengeFor(verifier)), true);
assert.equal(verifyPkce("b".repeat(43), pkceChallengeFor(verifier)), false);
assert.equal(verifyPkce("short", pkceChallengeFor("short")), false);
assert.equal(verifyPkce(verifier, verifier), false);
assert.equal(verifyPkce(undefined, pkceChallengeFor(verifier)), false);

// --- Özel adres ---
for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0",
  "224.0.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.1.2.3", "ff02::1", "garbage"]) {
  assert.equal(isPrivateAddress(ip), true, ip);
}
for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);

// --- CIMD client_id biçimi ve SSRF ---
assert.equal(isCimdClientId("https://app.example.com/oauth/client.json"), true);
for (const bad of ["https://app.example.com", "https://app.example.com/", "http://app.example.com/c.json", "https://127.0.0.1/c.json",
  "https://[::1]/c.json", "https://app.example.com:8443/c.json", "https://u@app.example.com/c.json", "https://app.example.com/c.json#x",
  "https://localhost/c.json", "https://metadata.internal/c.json", "dvc_abc"]) {
  assert.equal(isCimdClientId(bad), false, bad);
}
const resolver = (map) => async (host) => map[host] || [];
await assert.rejects(resolvePublicAddress("a.example.com", resolver({ "a.example.com": [{ address: "10.0.0.5", family: 4 }] })), /özel ağa/);
await assert.rejects(resolvePublicAddress("a.example.com", resolver({ "a.example.com": [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }] })));
await assert.rejects(resolvePublicAddress("a.example.com", resolver({ "a.example.com": [{ address: "::ffff:127.0.0.1", family: 6 }] })));
await assert.rejects(resolvePublicAddress("a.example.com", resolver({})));
assert.equal((await resolvePublicAddress("a.example.com", resolver({ "a.example.com": [{ address: "93.184.216.34", family: 4 }] }))).address, "93.184.216.34");

const url = "https://app.example.com/client.json";
const doc = { client_id: url, client_name: "Example Agent", redirect_uris: ["http://127.0.0.1:3000/cb"], logo_uri: "https://app.example.com/l.png", token_endpoint_auth_method: "none" };
let requested = 0;
const request = async () => { requested += 1; return JSON.stringify(doc); };
const publicResolver = resolver({ "app.example.com": [{ address: "93.184.216.34", family: 4 }] });
const meta = await fetchClientMetadata(url, { request, resolveAll: publicResolver });
assert.equal(meta.name, "Example Agent"); assert.equal(meta.logoUri, "https://app.example.com/l.png"); assert.equal(requested, 1);
// Özel adrese çözülen host: istek hiç atılmaz
requested = 0;
assert.equal(await fetchClientMetadata(url, { request, resolveAll: resolver({ "app.example.com": [{ address: "169.254.169.254", family: 4 }] }) }), null);
assert.equal(requested, 0, "SSRF: özel adrese istek atılmamalı");
// Belge doğrulaması
assert.equal(validateClientMetadata({ ...doc, client_id: "https://other.example.com/c.json" }, url), null);
assert.equal(validateClientMetadata({ ...doc, redirect_uris: ["javascript:x"] }, url), null);
assert.equal(validateClientMetadata({ ...doc, redirect_uris: [] }, url), null);
assert.equal(validateClientMetadata({ ...doc, client_name: "  " }, url), null);
assert.equal(validateClientMetadata({ ...doc, token_endpoint_auth_method: "client_secret_basic" }, url), null);
assert.equal(validateClientMetadata({ ...doc, logo_uri: "http://x/l.png" }, url).logoUri, null);
assert.equal(await fetchClientMetadata(url, { request: async () => "{not json", resolveAll: publicResolver }), null);
assert.equal(await fetchClientMetadata(url, { request: async () => "x".repeat(70000), resolveAll: publicResolver }), null);

// --- Kapsam ---
assert.deepEqual(parseRequestedScopes("deploy read"), ["read", "deploy"]);
assert.deepEqual(parseRequestedScopes(undefined), ["read", "deploy", "env", "support"]);
assert.equal(parseRequestedScopes("read admin"), null);
assert.deepEqual(narrowScopes(["read", "deploy", "env"], ["read", "deploy"]), ["read", "deploy"]);
assert.equal(narrowScopes(["read", "deploy"], ["read", "env"]), null, "istenmeyen kapsam eklenemez");
assert.equal(narrowScopes(["read", "deploy"], ["deploy"]), null, "read zorunlu");
assert.equal(narrowScopes(["read"], ["read", "admin"]), null);

// --- Kaynak (RFC 8707) ---
assert.equal(resourceMatches("https://mcp.deployvera.com/mcp"), true);
assert.equal(resourceMatches("https://MCP.deployvera.com/mcp/"), true);
assert.equal(resourceMatches("https://mcp.deployvera.com"), false);
assert.equal(resourceMatches("https://evil.example.com/mcp"), false);
assert.equal(resourceMatches("http://mcp.deployvera.com/mcp"), false);
assert.equal(resourceMatches("http://127.0.0.1:18001/mcp", "http://127.0.0.1:18001/mcp"), true); // geliştirme: döngü adresinde düz http
assert.equal(resourceMatches("http://127.0.0.1:18001/mcp"), false);
const lanResource = "http://mcp.workspace.192.168.10.47.sslip.io/mcp";
const strictResourceEnv = { INTERNAL_MODE: "false", DEPLOYVERA_ALLOW_HTTP: "false" };
assert.equal(resourceMatches("http://evil.example.com/mcp", "http://evil.example.com/mcp", strictResourceEnv), false);
assert.equal(canonicalResource(lanResource, strictResourceEnv), null);
assert.equal(resourceMatches(lanResource, lanResource, strictResourceEnv), false);
for (const env of [{ INTERNAL_MODE: "true" }, { DEPLOYVERA_ALLOW_HTTP: "true" }]) {
  assert.equal(canonicalResource(lanResource, env), lanResource);
  assert.equal(resourceMatches(lanResource, lanResource, env), true);
}
assert.equal(resourceMatches(undefined), false);

// --- DCR ---
assert.equal(validateRegistration({ client_name: "X", redirect_uris: ["http://127.0.0.1:1/cb"] }).ok, true);
assert.equal(validateRegistration({ redirect_uris: [] }).ok, false);
assert.equal(validateRegistration({ redirect_uris: ["https://a.example/1", "https://a.example/2", "https://a.example/3", "https://a.example/4", "https://a.example/5", "https://a.example/6"] }).ok, false);
assert.equal(validateRegistration({ redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "client_secret_basic" }).ok, false);
assert.equal(validateRegistration({ redirect_uris: ["javascript:1"] }).error, "invalid_redirect_uri");

// DCR görünen adı: client_name yoksa/boşsa tanınmış istemci ailesi, değilse genel ad; verilen ad korunur.
const claudeCb = "https://claude.ai/api/mcp/auth_callback";
assert.equal(validateRegistration({ redirect_uris: [claudeCb] }).name, "Claude");
assert.equal(validateRegistration({ client_name: "", redirect_uris: [claudeCb] }).name, "Claude");
assert.equal(validateRegistration({ client_name: "  \u0000 ", redirect_uris: [claudeCb] }).name, "Claude");
assert.equal(validateRegistration({ client_name: null, redirect_uris: [claudeCb] }).name, "Claude");
assert.equal(validateRegistration({ client_name: "claudeai", redirect_uris: [claudeCb] }).name, "claudeai");
assert.equal(validateRegistration({ client_name: 42, redirect_uris: [claudeCb] }).error, "invalid_client_metadata");
assert.equal(validateRegistration({ redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] }).name, "ChatGPT");
assert.equal(validateRegistration({ redirect_uris: ["cursor://anysphere.cursor-retrieval/oauth/callback"] }).name, "Cursor");
assert.equal(validateRegistration({ redirect_uris: ["http://127.0.0.1:1/cb"] }).name, DCR_FALLBACK_CLIENT_NAME);
assert.equal(fallbackClientName([claudeCb, "cursor://x/cb"]), DCR_FALLBACK_CLIENT_NAME); // karışık aileler: genel ad
assert.equal(fallbackClientName([claudeCb, "https://evil.example/cb"]), DCR_FALLBACK_CLIENT_NAME);
for (const bad of ["https://claude.ai.evil.com/cb", "https://evilclaude.ai/cb", "https://claude.ai@evil.com/cb", "http://claude.ai/cb", "https://chatgpt.com.evil.com/", "not a url"]) {
  assert.equal(knownClientFamily(bad), null, bad);
}

// Alan adıyla doğrulanmış istemci: yalnız CIMD + aynı https ana makinesi.
const claudeCimd = { kind: "cimd", clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata" };
assert.equal(verifiedClientDomain(claudeCimd, "https://claude.ai/api/mcp/auth_callback"), "claude.ai");
assert.equal(verifiedClientDomain(claudeCimd, "https://evil.example/cb"), null);
assert.equal(verifiedClientDomain(claudeCimd, "cursor://x/cb"), null);
assert.equal(verifiedClientDomain({ kind: "dcr", clientId: "dvc_x" }, "https://claude.ai/api/mcp/auth_callback"), null);
assert.equal(verifiedClientDomain({ kind: "cimd", clientId: "https://app.example/c.json" }, "https://www.app.example/cb"), null);
assert.equal(verifiedClientDomain(null, "https://claude.ai/cb"), null);

// --- AS meta verisi ---
const metadata = authorizationServerMetadata({ PANEL_URL: "https://deployvera.com" });
assert.equal(metadata.issuer, "https://api.deployvera.com");
assert.equal(metadata.authorization_endpoint, "https://deployvera.com/oauth/authorize");
assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
assert.equal(metadata.client_id_metadata_document_supported, true);
assert.equal(metadata.token_endpoint, "https://api.deployvera.com/oauth/token");

// --- Jetonlar ---
const access = generateAccessToken();
assert.match(access, /^dvo_[A-Za-z0-9_-]{43}$/); assert.equal(parseOauthAccessToken(access), access);
assert.equal(parseOauthAccessToken(`${access}x`), null);
assert.match(generateRefreshToken(), /^dvr_/); assert.equal(parseRefreshToken(access), null);
assert.equal(hashSecret(access).length, 64);
const redirect = new URL(buildRedirect("http://127.0.0.1:9/cb", { code: "c", state: "s s" }));
assert.equal(redirect.searchParams.get("state"), "s s"); assert.equal(redirect.searchParams.get("iss"), "https://api.deployvera.com");

// --- Onay parmak izi ---
const route = "/deployments/:id/builds/:buildId/rollback";
const fp = approvalFingerprint({ method: "post", pattern: route, params: { id: "d1", buildId: "b1" }, body: {} });
assert.equal(fp.method, "POST");
assert.deepEqual(approvalFingerprint({ method: "POST", pattern: route, params: { buildId: "b1", id: "d1" }, body: undefined }), fp, "boş gövde = {} ve parametre sırası önemsiz");
assert.notEqual(approvalFingerprint({ method: "POST", pattern: route, params: { id: "d1", buildId: "b2" }, body: {} }).params.buildId, "b1");
assert.notEqual(approvalFingerprint({ method: "POST", pattern: route, params: { id: "d1", buildId: "b1" }, body: { a: 1 } }).bodyHash, fp.bodyHash);
assert.equal(approvalFingerprint({ method: "POST", pattern: route, params: {}, body: { a: 1, b: 2 } }).bodyHash,
  approvalFingerprint({ method: "POST", pattern: route, params: {}, body: { b: 2, a: 1 } }).bodyHash, "anahtar sırası önemsiz");
assert.equal(approvalKindFor({ method: "POST", pattern: route }), "rollback");
assert.equal(approvalKindFor({ method: "DELETE", pattern: "/deployments/:id/envs/:envUuid" }), "delete_env");
assert.equal(approvalKindFor({ method: "POST", pattern: "/deployments/:id/deploy" }), null);
assert.equal(approvalKindFor({ method: "POST", pattern: "/deployments/:id/deploy", requireDeployApproval: true }), "deploy");
assert.equal(approvalKindFor({ method: "POST", pattern: "/deployments/:id/repository-commits/:sha/deploy", requireDeployApproval: true }), "deploy_commit");
assert.equal(approvalKindFor({ method: "GET", pattern: "/deployments/:id", requireDeployApproval: true }), null);
// Proje oluşturma ve alan adı: jeton ayarından bağımsız HER ZAMAN onay; doğrulama başlatma ve okumalar onaysız
assert.equal(approvalKindFor({ method: "POST", pattern: "/services/:id/deployments" }), "create_project");
assert.equal(approvalKindFor({ method: "PATCH", pattern: "/deployments/:id/domain" }), "set_domain");
assert.equal(approvalKindFor({ method: "DELETE", pattern: "/deployments/:id/domain" }), "remove_domain");
assert.equal(approvalKindFor({ method: "POST", pattern: "/deployments/:id/domain/verification" }), null);
// Denetim env-write-routes-not-approval-gated: mevcut anahtarı ezen yazma HER ZAMAN onay ister (silmeyle aynı güç);
// yalnız yeni anahtar ekleme ve apply (yeniden başlatma), jeton "her dağıtımda onay" ise onay ister.
for (const pattern of ["/deployments/:id/envs", "/deployments/:id/envs/bulk"]) {
  assert.equal(approvalKindFor({ method: "POST", pattern, envOverwrite: true }), pattern.endsWith("bulk") ? "set_env_bulk" : "set_env");
  assert.equal(approvalKindFor({ method: "POST", pattern, envOverwrite: false }), null, "yalnız yeni anahtar: ayarsız jetonda onay yok");
  assert.notEqual(approvalKindFor({ method: "POST", pattern, envOverwrite: false, requireDeployApproval: true }), null);
}
assert.equal(approvalKindFor({ method: "GET", pattern: "/deployments/:id/envs", envOverwrite: true }), null);
assert.equal(approvalKindFor({ method: "POST", pattern: "/deployments/:id/envs/apply" }), null);
assert.equal(approvalKindFor({ method: "POST", pattern: "/deployments/:id/envs/apply", requireDeployApproval: true }), "apply_env");
{
  const { envWriteOverwrites, envKeysFromBody, isEnvWriteRoute } = await import("./agent-approvals.js");
  assert.equal(isEnvWriteRoute({ method: "POST", pattern: "/deployments/:id/envs/bulk" }), true);
  assert.equal(isEnvWriteRoute({ method: "POST", pattern: "/deployments/:id/envs/apply" }), false);
  assert.deepEqual(envKeysFromBody({ vars: [{ key: " A ", value: "s3cret" }, { key: "B" }] }), ["A", "B"]);
  assert.deepEqual(envKeysFromBody({ key: "X", value: "s3cret" }), ["X"]);
  assert.equal(envWriteOverwrites({ vars: [{ key: "NEW", value: "v" }] }, ["OLD"]), false);
  assert.equal(envWriteOverwrites({ vars: [{ key: "OLD", value: "v" }, { key: "NEW" }] }, ["OLD"]), true);
  assert.equal(envWriteOverwrites({ key: "OLD" }, null), true, "mevcut anahtarlar okunamazsa güvenli taraf: onay");
  const d = describeAction("set_env_bulk", { id: "d1" }, "api", { envKeys: ["DATABASE_URL", "API_KEY"] });
  assert.equal(d.detail, "DATABASE_URL, API_KEY ortam değişkenleri yazılacak (değerler gösterilmez)");
  assert.ok(!JSON.stringify(d).includes("s3cret"));
}
{
  // Rotalar gerçekten onay ara katmanına bağlı olmalı (yalnız saf harita yetmez).
  const { readFileSync } = await import("node:fs");
  const idx = appSource;
  for (const route of ["/deployments/:id/envs", "/deployments/:id/envs/bulk", "/deployments/:id/envs/apply", "/deployments/:id/envs/:envUuid"]) {
    const line = idx.split("\n").find((l) => l.startsWith(`router.${route.endsWith(":envUuid") ? "delete" : "post"}("${route}",`));
    assert.ok(line, `${route} rotası bulunamadı`);
    assert.ok(line.includes("requireApproval"), `${route} requireApproval içermeli`);
  }
}
assert.equal(approvalKindFor({ method: "POST", pattern: "/domains/connections/:deploymentId/check" }), null);
assert.equal(approvalKindFor({ method: "GET", pattern: "/github/repositories" }), null);
assert.match(describeAction("rollback", { buildId: "abcdef123456" }, "api").detail, /abcdef12/);
{
  const uuid = "abcdef1234567890";
  assert.equal(describeAction("delete_env", { envUuid: uuid }, "api", { envKey: "DATABASE_URL" }).detail, "DATABASE_URL ortam değişkeni silinecek");
  assert.equal(describeAction("delete_env", { envUuid: uuid }, "api", { envKey: "bad key; rm" }).detail, "abcdef12 ortam değişkeni silinecek", "geçersiz ad kısa uuid'ye düşer");
  assert.equal(describeAction("delete_env", { envUuid: uuid }, "api").detail, "abcdef12 ortam değişkeni silinecek");
  const lookup = async () => [{ uuid: "x", key: "OTHER", value: "s3cret" }, { uuid, key: "DATABASE_URL", value: "postgres://secret" }];
  assert.equal(await resolveEnvKey("u", "d", uuid, lookup), "DATABASE_URL");
  assert.equal(await resolveEnvKey("u", "d", "nope", lookup), null);
  assert.equal(await resolveEnvKey("u", "d", uuid, async () => { throw new Error("boom"); }), null);
  const d = describeAction("delete_env", { envUuid: uuid }, "api", { envKey: await resolveEnvKey("u", "d", uuid, lookup) });
  assert.ok(!JSON.stringify(d).includes("secret"), "değer sızmaz");
  // create_project: hizmet adı + depo + dal onay sayfasında görünür; kimlik bilgisi/sorgu içeren adres atılır
  const c = describeAction("create_project", { id: "s1" }, "Starter", { repoUrl: "https://github.com/acme/api", branch: "main", appName: "api" });
  assert.equal(c.kind, "create_project"); assert.equal(c.projectName, "Starter");
  assert.match(c.detail, /Starter/); assert.match(c.detail, /github\.com\/acme\/api/); assert.match(c.detail, /dal: main/);
  assert.equal(c.repoUrl, "https://github.com/acme/api"); assert.equal(c.branch, "main");
  const evil = describeAction("create_project", { id: "s1" }, "Starter", { repoUrl: "https://user:tok@github.com/acme/api?x=1", branch: "bad branch;" });
  assert.ok(!JSON.stringify(evil).includes("tok")); assert.equal(evil.repoUrl, undefined); assert.equal(evil.branch, undefined);
  const sd = describeAction("set_domain", { id: "d1" }, "web", { domain: "Example.COM" });
  assert.equal(sd.domain, "example.com"); assert.match(sd.detail, /example\.com/); assert.equal(sd.projectName, "web");
  assert.equal(describeAction("remove_domain", { id: "d1" }, "web", { domain: "x y" }).domain, undefined);
  assert.match(describeAction("remove_domain", { id: "d1" }, "web", { domain: "example.com" }).detail, /example\.com/);
}

const future = new Date(Date.now() + 60000).toISOString();
const row = { user_id: "u", token_id: "t", method: fp.method, route: fp.route, params: fp.params, body_hash: fp.bodyHash, status: "approved", expires_at: future };
const ctx = { userId: "u", tokenId: "t", fingerprint: fp };
assert.deepEqual(verifyApproval(row, ctx), { ok: true });
assert.equal(verifyApproval({ ...row, status: "used" }, ctx).code, "APPROVAL_INVALID");
assert.equal(verifyApproval({ ...row, status: "pending" }, ctx).code, "APPROVAL_PENDING");
assert.equal(verifyApproval({ ...row, status: "denied" }, ctx).code, "APPROVAL_DENIED");
assert.equal(verifyApproval({ ...row, expires_at: new Date(Date.now() - 1).toISOString() }, ctx).code, "APPROVAL_EXPIRED");
assert.equal(verifyApproval(row, { ...ctx, tokenId: "other" }).code, "APPROVAL_INVALID");
assert.equal(verifyApproval(row, { ...ctx, userId: "other" }).code, "APPROVAL_INVALID");
assert.equal(verifyApproval({ ...row, body_hash: "0".repeat(64) }, ctx).code, "APPROVAL_INVALID");
assert.equal(verifyApproval({ ...row, params: { id: "d1", buildId: "zzz" } }, ctx).code, "APPROVAL_INVALID");
assert.equal(verifyApproval(undefined, ctx).code, "APPROVAL_INVALID");
assert.equal(effectiveStatus({ status: "pending", expires_at: new Date(Date.now() - 1) }), "expired");
console.log("✓ agent OAuth/onay saf parçalar");

// Node 20+ lookup sözleşmesi: all:true -> dizi, aksi halde (adres, aile); özel adres reddedilir.
{
  const pub = async () => [{ address: "93.184.216.34", family: 4 }];
  const priv = async () => [{ address: "10.0.0.5", family: 4 }];
  const call = (lookup, opts) => new Promise((resolve) => lookup("claude.ai", opts, (...args) => resolve(args)));
  assert.deepEqual(await call(makeGuardedLookup(pub), { all: true }), [null, [{ address: "93.184.216.34", family: 4 }]]);
  assert.deepEqual(await call(makeGuardedLookup(pub), {}), [null, "93.184.216.34", 4]);
  const [err] = await call(makeGuardedLookup(priv), { all: true });
  assert.equal(err.code, "CIMD_PRIVATE_ADDRESS");
}
console.log("✓ guarded lookup all:true");

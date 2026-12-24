import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertComposeDeployable, validateComposeSource, composeDeploymentsEnabled, composeFileFromLocation,
  ComposeRejectedError,
} from "./compose-guard.js";
import { buildApplicationMode, applicationDomainFields } from "./coolify.js";

const payload = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
const GOOD = "services:\n  web:\n    image: nginx\n    expose: ['80']\n";
const EVIL = "services:\n  web:\n    image: nginx\n    privileged: true\n    volumes: ['/var/run/docker.sock:/s']\n";
const SHA = "a".repeat(40);
const readerFor = (files, { sha = SHA, failHead = false } = {}) => async () => ({
  headSha: async () => { if (failHead) throw new Error("boom"); return sha; },
  readFile: async (name, ref) => { assert.equal(ref, sha, "dosya doğrulanan commit'ten okunmalı"); return files[name] ?? null; },
});
const context = { userId: "u1", sourceProvider: "GITHUB", repoUrl: "https://github.com/a/b", branch: "main" };

// bayrak: yalnız tam "true"
assert.equal(composeDeploymentsEnabled({}), true);
assert.equal(composeDeploymentsEnabled({ COMPOSE_DEPLOYMENTS_ENABLED: "false" }), false);
assert.equal(composeDeploymentsEnabled({ COMPOSE_DEPLOYMENTS_ENABLED: "0" }), false);
assert.equal(composeDeploymentsEnabled({ COMPOSE_DEPLOYMENTS_ENABLED: "off" }), false);
assert.equal(composeDeploymentsEnabled({ COMPOSE_DEPLOYMENTS_ENABLED: " TRUE " }), true);

// dosya adı: yalnız kök .yml/.yaml
assert.equal(composeFileFromLocation(undefined), "docker-compose.yaml");
assert.equal(composeFileFromLocation("/compose.yml"), "compose.yml");
for (const evil of ["/etc/passwd", "../x.yml", "/a/b.yml", "x.yml;rm", "/x.txt", "x\\y.yml", 5, "/.yml", "/ x.yml"]) assert.equal(composeFileFromLocation(evil), null, String(evil));

// geçerli dosya: doğrulanır, sha döner
{
  const r = await validateComposeSource(context, { composeFile: "docker-compose.yml", readerFor: readerFor({ "docker-compose.yml": payload(GOOD) }) });
  assert.equal(r.sha, SHA);
  assert.deepEqual(r.validation.summary.publicPorts, [{ service: "web", port: 80 }]);
}
// kötü niyetli dosya
await assert.rejects(validateComposeSource(context, { composeFile: "docker-compose.yml", readerFor: readerFor({ "docker-compose.yml": payload(EVIL) }) }),
  (e) => e instanceof ComposeRejectedError && e.code === "COMPOSE_INVALID" && e.issues.some((i) => i.code === "privileged") && e.issues.some((i) => i.code === "docker_socket"));
// dosya yok / okunamıyor / kaynak desteklenmiyor / çok büyük / kod çözülemeyen
await assert.rejects(validateComposeSource(context, { readerFor: readerFor({}) }), (e) => e.issues[0].code === "compose_missing");
await assert.rejects(validateComposeSource(context, { readerFor: readerFor({}, { failHead: true }) }), (e) => e.issues[0].code === "compose_unreadable");
await assert.rejects(validateComposeSource(context, { readerFor: async () => null }), (e) => e.issues[0].code === "compose_source_unsupported");
await assert.rejects(validateComposeSource(context, { composeFile: "../../etc/passwd", readerFor: readerFor({}) }), (e) => e.issues[0].code === "compose_location");
await assert.rejects(validateComposeSource(context, { readerFor: readerFor({ "docker-compose.yaml": payload("x".repeat(200_000)) }) }), (e) => e.issues[0].code === "too_large");
await assert.rejects(validateComposeSource(context, { readerFor: readerFor({ "docker-compose.yaml": { type: "file", encoding: "none", content: "x" } }) }), (e) => e.issues[0].code === "too_large");
await assert.rejects(validateComposeSource(context, { readerFor: readerFor({ "docker-compose.yaml": payload("a: [") }) }), (e) => e.code === "COMPOSE_INVALID" && e.issues[0].code === "invalid_yaml");
await assert.rejects(validateComposeSource(context, { readerFor: readerFor({}, { sha: "not-a-sha; rm" }) }), (e) => e.issues[0].code === "compose_unreadable");

// kapı: compose olmayan uygulama dokunulmaz
{
  let pinned = 0;
  const r = await assertComposeDeployable({ userId: "u1", deployment: context, application: { build_pack: "nixpacks" }, pinCommit: async () => { pinned += 1; }, enforce: true, readerFor: readerFor({}) });
  assert.deepEqual(r, { skipped: true });
  assert.equal(pinned, 0);
}
const app = { uuid: "abcd1234", build_pack: "dockercompose", base_directory: "/", docker_compose_location: "/docker-compose.yaml", git_branch: "main" };
// zorlama açık + geçerli: sha sabitlenir
{
  const pins = [];
  const r = await assertComposeDeployable({ userId: "u1", deployment: context, application: app, pinCommit: async (sha) => pins.push(sha), enforce: true, readerFor: readerFor({ "docker-compose.yaml": payload(GOOD) }) });
  assert.deepEqual(pins, [SHA]);
  assert.equal(r.sha, SHA);
}
// zorlama açık + ihlal: reddedilir, SABİTLEME YOK (sonra Coolify'a gitmez)
{
  const pins = [];
  await assert.rejects(assertComposeDeployable({ userId: "u1", deployment: context, application: app, pinCommit: async (sha) => pins.push(sha), enforce: true, readerFor: readerFor({ "docker-compose.yaml": payload(EVIL) }) }), ComposeRejectedError);
  assert.deepEqual(pins, []);
}
// zorlama açık + alt dizin / konum kaçışı
for (const patch of [{ base_directory: "/apps/x" }, { docker_compose_location: "/../etc/x.yml" }, { docker_compose_location: "/sub/c.yml" }]) {
  await assert.rejects(assertComposeDeployable({ userId: "u1", deployment: context, application: { ...app, ...patch }, pinCommit: async () => {}, enforce: true, readerFor: readerFor({ "docker-compose.yaml": payload(GOOD) }) }), (e) => e.issues[0].code === "compose_location");
}
// zorlama kapalı (eski yönetici Compose uygulaması): engellenmez, sabitlenmez, uyarı yazılır
{
  const warnings = [];
  const pins = [];
  const r = await assertComposeDeployable({ userId: "u1", deployment: context, application: app, pinCommit: async (s) => pins.push(s), enforce: false, warn: (m) => warnings.push(m), readerFor: readerFor({ "docker-compose.yaml": payload(EVIL) }) });
  assert.equal(r.skipped, true);
  assert.deepEqual(pins, []);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes("docker.sock"), "günlüğe dosya içeriği sızmamalı");
}
// sağlayıcı hatası zorlamada deploy'u durdurur (fail-closed), bayrak kapalıyken de beklenmedik hata yutulmaz
await assert.rejects(assertComposeDeployable({ userId: "u1", deployment: context, application: app, pinCommit: async () => {}, enforce: true, readerFor: readerFor({}, { failHead: true }) }), ComposeRejectedError);
await assert.rejects(assertComposeDeployable({ userId: "u1", deployment: context, application: app, pinCommit: async () => { throw new Error("coolify down"); }, enforce: true, readerFor: readerFor({ "docker-compose.yaml": payload(GOOD) }) }), /coolify down/);

// Coolify gövdesi
assert.deepEqual(buildApplicationMode({ buildPack: "dockercompose", composeLocation: "/compose.yml", port: 3000, isStatic: true }), { docker_compose_location: "/compose.yml", base_directory: "/" });
assert.deepEqual(applicationDomainFields({ buildPack: "dockercompose", exposure: "PUBLIC", domain: "x.example", composeDomains: [] }), {});
assert.deepEqual(applicationDomainFields({ buildPack: "dockercompose", exposure: "PUBLIC", composeDomains: [{ name: "web", domain: "https://x.example:80" }] }), { docker_compose_domains: [{ name: "web", domain: "https://x.example:80" }] });
assert.deepEqual(applicationDomainFields({ buildPack: "nixpacks", exposure: "PUBLIC", domain: "x.example" }), { domains: "x.example" });
assert.deepEqual(applicationDomainFields({ buildPack: "nixpacks", exposure: "PUBLIC" }), { autogenerate_domain: true });
assert.equal(buildApplicationMode({ buildPack: "nixpacks", port: 3000 }).ports_exposes, "3000");

// Bağlantı denetimi (kaynak okuma): her Coolify deploy/başlat/yeniden başlat yolu kapıdan geçmeli
const coolify = readFileSync(new URL("./coolify.js", import.meta.url), "utf8");
const gateCalls = coolify.match(/await composeGate\(/g) ?? [];
assert.ok(gateCalls.length >= 3, "triggerDeploy, restartApplication (Compose) ve startApplication kapıdan geçmeli");
assert.match(coolify, /export async function triggerDeploy[\s\S]*?await composeGate\([\s\S]*?request\("\/deploy"/, "triggerDeploy: kapı /deploy'dan önce");
assert.match(coolify, /dockercompose"\) \{\s*await composeGate\([\s\S]*?request\("\/deploy"/, "restartApplication: kapı /deploy'dan önce");
assert.match(coolify, /export async function startApplication\(uuid\) \{\s*await composeGate/, "startApplication: kapı");
const deployments = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(deployments, /const BUILD_PACKS = new Set\(\[[^\]]*\.\.\.\(composeDeploymentsEnabled\(\) \? \["dockercompose"\] : \[\]\)\]\)/, "dockercompose yalnız bayrakla BUILD_PACKS'te");
assert.match(deployments, /COMPOSE_DEPLOYMENTS_ENABLED=true iken/);
// Bayrak kapalıyken yaratma yolu dockercompose'u reddeder
{
  const { runInNewContext } = await import("node:vm");
  const source = deployments.match(/export function normalizeCreationBuildPack[\s\S]*?\n}\n/)[0];
  class DeployError extends Error { constructor(code) { super(code); this.code = code; } }
  const off = runInNewContext(`(${source.replace("export ", "")})`, { DeployError, BUILD_PACKS: new Set(["nixpacks", "dockerfile", "static", "railpack"]) });
  assert.throws(() => off("dockercompose"), (e) => e.code === "BUILD_SETTINGS_UNSUPPORTED");
  const on = runInNewContext(`(${source.replace("export ", "")})`, { DeployError, BUILD_PACKS: new Set(["nixpacks", "dockerfile", "static", "railpack", "dockercompose"]) });
  assert.equal(on("dockercompose"), "dockercompose");
}
console.log("compose-guard smoke ok");

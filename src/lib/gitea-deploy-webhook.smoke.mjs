import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { giteaPushCoordinates, verifyGiteaWebhookSignature, giteaTargetMatchesSignedRepository } from "./gitea-deploy-webhook.js";

const secret = "test-gitea-webhook-secret";
const raw = Buffer.from('{"ref":"refs/heads/main"}');
const signature = crypto.createHmac("sha256", secret).update(raw).digest("hex");
assert.equal(verifyGiteaWebhookSignature(raw, signature, secret), true);
assert.equal(verifyGiteaWebhookSignature(raw, `0${signature.slice(1)}`, secret), false);
assert.deepEqual(
  giteaPushCoordinates({
    ref: "refs/heads/main", after: "a".repeat(40), repository: { full_name: "acme/control-panel" },
  }),
  { fullName: "acme/control-panel", branch: "main", commit: "a".repeat(40) },
);
assert.equal(giteaPushCoordinates({ ref: "refs/tags/v1", after: "a".repeat(40), repository: { full_name: "owner/repo" } }), null);
// Bulgu 10: depoya özel imza yalnız imzalanan repository.id ile eşleşen Gitea hedeflerini tetikler.
const victim = { source_provider: "GITEA", source_project_id: "42" };
assert.equal(giteaTargetMatchesSignedRepository(victim, 7), false, "başka depo kimliğiyle imzalı istek mağdur dağıtımı tetikleyemez");
assert.equal(giteaTargetMatchesSignedRepository(victim, 42), true);
assert.equal(giteaTargetMatchesSignedRepository({ source_provider: "PUBLIC", source_project_id: null }, 7), false);
assert.equal(giteaTargetMatchesSignedRepository({ source_provider: "GITEA", source_project_id: null }, 7), false);
assert.equal(giteaTargetMatchesSignedRepository(victim, null), true, "yönetici sistem webhook'u (paylaşılan sır) değişmez");
const indexSrc = appSource;
assert.match(indexSrc, /signedRepositoryId: repositorySigned \? repositoryId : null/);
const dep = fs.readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(dep, /giteaTargetMatchesSignedRepository\(target, signedRepositoryId\)/);
// Bulgu 11: yinelenen teslimat anahtarı değişkeni doğru ad (ReferenceError olmamalı).
const giteaPush = dep.slice(dep.indexOf("export async function deployGiteaPush"), dep.indexOf("export async function recoverMissedGitHubPushes"));
assert.doesNotMatch(giteaPush, /\bdeliveryKey\b/);
assert.match(dep, /if \(queued\.ignored\) \{ await redisClient\.del\(key\); continue; \}/);
// GitHub yolu: tanımsız `key` ReferenceError üretip webhook'u 503 yapıyordu.
const githubPush = dep.slice(dep.indexOf("export async function deployGitHubPush"), dep.indexOf("export async function deployGiteaPush"));
assert.doesNotMatch(githubPush, /redisClient\.(del|set)\(key\b/);
assert.match(githubPush, /if \(queued\.ignored\) \{ await redisClient\.del\(deliveryKey\)/);
assert.match(fs.readFileSync(new URL("../../db/148_gitea_push_targets_repository_id.sql", import.meta.url), "utf8"), /source_project_id BIGINT/);
console.log("✓ Gitea deploy webhook verification smoke test passed");

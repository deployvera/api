import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import {
  configuredInfrastructureTargets,
  configuredInfrastructureTargetsForPush,
  pushChangedFiles,
  deploymentHistoryContainsCommit,
  pushCoordinates,
  verifyGitHubWebhookSignature,
} from "./github-deploy-webhook.js";

const secret = "test-webhook-secret";
const raw = Buffer.from('{"ref":"refs/heads/main"}');
const signature = `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`;
assert.equal(verifyGitHubWebhookSignature(raw, signature, secret), true);
assert.equal(verifyGitHubWebhookSignature(raw, `${signature}0`, secret), false);

assert.deepEqual(
  pushCoordinates({
    ref: "refs/heads/main",
    repository: { full_name: "example-org/host-api" },
    installation: { id: 123456 },
  }),
  { fullName: "example-org/host-api", branch: "main", installationId: "123456" },
);
assert.equal(
  deploymentHistoryContainsCommit(
    { deployments: [{ commit: "abc123", status: "in_progress" }] },
    "ABC123",
  ),
  true,
);
assert.equal(
  deploymentHistoryContainsCommit([{ commit: "abc123", status: "failed" }], "abc123"),
  false,
);
assert.equal(
  pushCoordinates({
    ref: "refs/heads/feature/new-ui",
    repository: { full_name: "example-org/host-api" },
    installation: { id: 123456 },
  })?.branch,
  "feature/new-ui",
);

assert.deepEqual(
  configuredInfrastructureTargets(
    {
      "owner/api": "abc123",
      "invalid repo": "abc123",
      "owner/web": "bad-uuid",
    },
    "main",
  ),
  [{ fullName: "owner/api", branch: "main", uuid: "abc123", paths: [] }],
);
assert.equal(
  pushCoordinates({ ref: "refs/tags/v1", repository: { full_name: "example-org/host-api" }, installation: { id: 1 } }),
  null,
);
assert.equal(
  pushCoordinates({ ref: "refs/heads/main", repository: { full_name: "attacker/repo/extra" }, installation: { id: 1 } }),
  null,
);
assert.equal(
  pushCoordinates({ deleted: true, ref: "refs/heads/main", repository: { full_name: "owner/repo" }, installation: { id: 1 } }),
  null,
);
// Depo webhook'u (installation yok): koordinat döner, installationId boş; index.js boşken müşteri dağıtımını atlar.
const repoWebhookPush = pushCoordinates({ ref: "refs/heads/main", repository: { full_name: "owner/repo" } });
assert.deepEqual(repoWebhookPush, { fullName: "owner/repo", branch: "main", installationId: "" });
assert.equal(Boolean(repoWebhookPush.installationId), false);
// Geçersiz installation id hâlâ reddedilir; silinen ve tag push'ları installation'sız da yok sayılır.
assert.equal(
  pushCoordinates({ ref: "refs/heads/main", repository: { full_name: "owner/repo" }, installation: { id: "abc" } }),
  null,
);
assert.equal(pushCoordinates({ deleted: true, ref: "refs/heads/main", repository: { full_name: "owner/repo" } }), null);
assert.equal(pushCoordinates({ ref: "refs/tags/v1", repository: { full_name: "owner/repo" } }), null);

const infrastructure = { "example-org/host-api": "fake00000000000000000002" };
assert.deepEqual(
  configuredInfrastructureTargetsForPush({ fullName: "example-org/host-api", branch: "main" }, [], infrastructure),
  ["fake00000000000000000002"],
);
assert.deepEqual(
  configuredInfrastructureTargetsForPush({ fullName: "example-org/host-api", branch: "feature" }, [], infrastructure),
  [],
);
assert.deepEqual(
  configuredInfrastructureTargetsForPush({ fullName: "customer/project", branch: "main" }, [], infrastructure),
  [],
);

// Aynı depodan derlenen yan uygulama: yalnız kendi klasörü değiştiyse deploy.
const withTools = {
  "example-org/host-api": ["apiuuid", { uuid: "dbtools", paths: ["adminer/"] }, { uuid: "bad uuid" }],
};
const hostPush = { fullName: "example-org/host-api", branch: "main" };
assert.deepEqual(configuredInfrastructureTargetsForPush(hostPush, ["src/index.js"], withTools), ["apiuuid"]);
assert.deepEqual(
  configuredInfrastructureTargetsForPush(hostPush, ["adminer/launch.php", "src/index.js"], withTools),
  ["apiuuid", "dbtools"],
);
assert.deepEqual(
  configuredInfrastructureTargets(withTools, "main").map(({ uuid, paths }) => ({ uuid, paths })),
  [{ uuid: "apiuuid", paths: [] }, { uuid: "dbtools", paths: ["adminer/"] }],
);
assert.deepEqual(
  pushChangedFiles({ commits: [{ added: ["a"], modified: ["adminer/x"], removed: [] }, { modified: [1, "b"] }] }),
  ["a", "adminer/x", "b"],
);

const authorizationMigration = readFileSync(
  new URL("../../db/061_repository_installation_authorization.sql", import.meta.url),
  "utf8",
);
assert.match(authorizationMigration, /d\.source_installation_id\s*=\s*p_installation_id/i);
assert.match(authorizationMigration, /source_provider\s+IN\s*\('GITHUB',\s*'GITLAB'\)/i);
assert.match(authorizationMigration, /DROP FUNCTION IF EXISTS github_push_deployment_targets\(TEXT, TEXT\)/i);
const legacyReauthorizationMigration = readFileSync(
  new URL("../../db/063_restore_verified_github_auto_deploy.sql", import.meta.url),
  "utf8",
);
assert.match(legacyReauthorizationMigration, /d\.auto_deploy\s*=\s*FALSE/i);
assert.match(legacyReauthorizationMigration, /d\.source_installation_id/i);

console.log("✓ GitHub deploy webhook verification smoke test passed");

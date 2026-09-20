import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  configuredInfrastructureTargets,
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
);
assert.equal(
  null,
);
assert.equal(
  null,
);
assert.equal(
  null,
);

const infrastructure = { "example-org/host-api": "fake00000000000000000002" };
);
);
);

console.log("✓ GitHub deploy webhook verification smoke test passed");

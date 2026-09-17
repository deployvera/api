import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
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
);
assert.equal(
);
assert.equal(
);
assert.equal(
  null,
);
assert.equal(
);
assert.equal(
  null,
);
assert.equal(
  null,
);

console.log("✓ GitHub deploy webhook verification smoke test passed");

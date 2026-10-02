import assert from "node:assert/strict";
import crypto from "node:crypto";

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
console.log("✓ Gitea deploy webhook verification smoke test passed");

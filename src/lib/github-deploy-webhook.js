import crypto from "node:crypto";

function parseTargets(value) {
  try {
    const targets = JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

export function verifyGitHubWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature?.startsWith("sha256=")) return false;
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const received = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  return received.length === expectedBytes.length && crypto.timingSafeEqual(received, expectedBytes);
}

/**
 */
}

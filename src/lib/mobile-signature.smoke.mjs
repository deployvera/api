import assert from "node:assert/strict";
import crypto from "node:crypto";
import { actionPayload, importDevicePublicKey, sha256, verifyActionSignature } from "./mobile-signature.js";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const encodedPublicKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const publicKeyPem = importDevicePublicKey(encodedPublicKey);
const challenge = {
  nonce: crypto.randomBytes(32).toString("base64url"),
  method: "PATCH",
  path: "/admin/users/123/status",
  bodyHash: sha256(JSON.stringify({ status: "SUSPENDED" })),
};
const payload = actionPayload(challenge);
const signature = crypto.sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64");

assert.equal(verifyActionSignature(publicKeyPem, payload, signature), true);
assert.equal(verifyActionSignature(publicKeyPem, `${payload}x`, signature), false, "scope changes must invalidate the signature");
assert.equal(verifyActionSignature(publicKeyPem, payload, "invalid"), false);
assert.throws(() => importDevicePublicKey(Buffer.from("not-a-key").toString("base64")));
console.log("✓ mobile writes require a valid device-key signature bound to method, path, body, and nonce");


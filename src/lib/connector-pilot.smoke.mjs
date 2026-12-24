import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.ENCRYPTION_KEY ||= "0000000000000000000000000000000000000000000000000000000000000000";
const { normalizePrivateRepository, signaturePayload } = await import("./connector-pilot.js");

assert.equal(
  normalizePrivateRepository("ssh://git@192.168.10.7/project.git"),
  "ssh://git@192.168.10.7/project.git",
);
assert.equal(
  normalizePrivateRepository("http://192.168.10.7:81/acme/control-panel.git"),
  "http://192.168.10.7:81/acme/control-panel.git",
);
assert.throws(() => normalizePrivateRepository("ssh://192.168.10.7/project.git?command=bad"));
assert.throws(() => normalizePrivateRepository("http://git:secret@192.168.10.7/project.git"));
assert.throws(() => normalizePrivateRepository("http://10.attacker.example/project.git"));
assert.throws(() => normalizePrivateRepository("ssh://git@github.com/project.git"));
assert.equal(normalizePrivateRepository("ssh://git@gitserver/project.git"), "ssh://git@gitserver/project.git");

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const payload = signaturePayload("00000000-0000-4000-8000-000000000000", 123, "a".repeat(64));
const signature = crypto.sign(null, Buffer.from(payload), privateKey);
assert.equal(crypto.verify(null, Buffer.from(payload), publicKey, signature), true);
assert.equal(crypto.verify(null, Buffer.from(`${payload}x`), publicKey, signature), false);

console.log("✓ connector pilot smoke tests passed");

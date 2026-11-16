import assert from "node:assert/strict";

const source = [
  "docker run -e DB_PASSWORD='actual-value' -e PUBLIC_NAME=visible image",
  "git clone https://x-access-token:actual-token@github.com/acme/repo.git",
  'env: {"OTP_SECRET":"actual-otp", "PUBLIC_FLAG":"yes"}',
  "Authorization: Bearer actual-bearer-token",
  "safe\u202E<script>alert(1)</script>\u0000text",
].join("\n");
const result = sanitizeBuildLog(source);

assert.equal(result.includes("actual-value"), false);
assert.equal(result.includes("actual-token"), false);
assert.equal(result.includes("actual-otp"), false);
assert.equal(result.includes("actual-bearer-token"), false);
assert.match(result, /PUBLIC_NAME=visible/);
assert.match(result, /PUBLIC_FLAG/);
assert.equal(result.includes("\u202E"), false);
assert.equal(result.includes("\u0000"), false);
assert.match(result, /<script>alert\(1\)<\/script>/);

const oversized = sanitizeBuildLog(`start-${"x".repeat(510_000)}-tail`);
assert.ok(oversized.length < 501_000);
assert.match(oversized, /-tail$/);

// Çalışma zamanı logları: düz metin, { logs } ve alt-konteyner dizileri maskelenir; yapı korunur.
const runtimeLine = "boot ok\nDATABASE_PASSWORD=hunter2 PUBLIC_NAME=visible\nauthorization: Bearer abc.def.ghi\nclone https://user:s3cr3t@git.example/x.git";
const runtimePlain = redactRuntimeLogs(runtimeLine);
for (const leaked of ["hunter2", "abc.def.ghi", "s3cr3t"]) assert.equal(runtimePlain.includes(leaked), false, leaked);
assert.match(runtimePlain, /PUBLIC_NAME=visible/);
const runtimeObject = redactRuntimeLogs({ logs: runtimeLine, containers: [{ name: "web", logs: runtimeLine }], lines: 200 });
assert.equal(JSON.stringify(runtimeObject).includes("hunter2"), false);
assert.equal(runtimeObject.lines, 200);
assert.equal(runtimeObject.containers[0].name, "web");
assert.equal(redactRuntimeLogs(null), null);
assert.match(src, /logs: redactRuntimeLogs\(await deploymentLogs\(resourceUserId\(req\)/, "müşteri/jeton log rotası maskeler");

console.log("✓ deployment build log sanitization smoke test passed");

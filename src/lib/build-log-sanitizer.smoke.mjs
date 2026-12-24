import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { sanitizeBuildLog, redactRuntimeLogs, redactLogLineKeepingColors } from "./build-log-sanitizer.js";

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
const src = appSource;
assert.match(src, /logs: redactRuntimeLogs\(await deploymentLogs\(resourceUserId\(req\)/, "müşteri/jeton log rotası maskeler");

for (const line of ["password=hunter2", "token = hunter2", '{"password":"hunter2"}', '{"secret": "hunter2"}', '{"x-api-key":"hunter2"}']) {
  assert.equal(redactRuntimeLogs(line).includes("hunter2"), false, `ön eki olmayan anahtar da maskelenir: ${line}`);
}
assert.equal(redactRuntimeLogs("next=token=hunter2 url=/a?token=hunter2").includes("hunter2"), false, "iç içe atama");
assert.equal(redactRuntimeLogs("GET /cb?token=hunter2&page=2"), "GET /cb?token=[REDACTED]&page=2", "sorgudaki gizli olmayan parametre kalır");
assert.equal(redactRuntimeLogs("GET /cb?page=2&token=hunter2&password=\"hunter2\"").includes("hunter2"), false);
assert.equal(redactRuntimeLogs("Proceed?PASSWORD=a&hunter2").includes("hunter2"), false, "ardından ad= gelmeyen & parolanın parçasıdır");
assert.equal(redactRuntimeLogs("password=a&hunter2").includes("hunter2"), false, "sorgu dışında & parolanın parçasıdır");
const started = Date.now();
for (const hostile of ["token", '"token', "token=", 'token="', "a ", "-e token", "https://a", "?token=a&", "?token=" + "&a".repeat(9)]) redactRuntimeLogs(hostile.repeat(100_000));
assert.ok(Date.now() - started < 5_000, "düşmanca uzun satır olay döngüsünü kilitlemez");
assert.equal(redactRuntimeLogs("level=info msg=ready port=3000"), "level=info msg=ready port=3000");

const ESC = "\u001b";
assert.equal(redactLogLineKeepingColors(`${ESC}[32mready${ESC}[0m`), `${ESC}[32mready${ESC}[0m`, "logun kendi rengi korunur");
for (const line of [`API_${ESC}[1mTOKEN=hunter2`, `${ESC}[34m"password"${ESC}[39m:${ESC}[32m"hunter2"${ESC}[39m`]) {
  const safe = redactLogLineKeepingColors(line);
  assert.equal(safe.includes("hunter2"), false, "renk kodu maskelemeyi atlatamaz");
  assert.equal(safe.includes(ESC), false);
}
assert.equal(redactLogLineKeepingColors(`${ESC}[2Jclear${ESC}[31mred`).includes(ESC), false, "renk dışı kaçış dizisi geçmez");

console.log("✓ deployment build log sanitization smoke test passed");

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

if (process.env.NODE_ENV !== "test" || !["127.0.0.1", "localhost"].includes(process.env.DB_HOST)) {
  throw new Error("Bu test yalnız NODE_ENV=test ve loopback PostgreSQL üzerinde çalıştırılabilir");
}

const execFileAsync = promisify(execFile);
const temp = await mkdtemp(path.join(os.tmpdir(), "deployvera-connector-integration-"));
process.env.CONNECTOR_PILOT_ENABLED = "true";
process.env.CONNECTOR_MIRROR_ROOT = path.join(temp, "mirrors");
process.env.COOLIFY_URL = "https://coolify.example.test";
process.env.COOLIFY_TOKEN = "connector-integration-token";
process.env.COOLIFY_SERVER_UUID = "connector-integration-server";

const originalFetch = global.fetch;
const coolifyPatches = [];
global.fetch = async (url, options = {}) => {
  if (String(url).startsWith("https://coolify.example.test/api/v1/applications/")) {
    const method = String(options.method || "GET").toUpperCase();
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    // The build-limit sync reads the env list after the limits patch; it must see a real (empty) list.
    if (method === "GET" && String(url).includes("/envs")) return json([]);
    if (method === "PATCH") coolifyPatches.push(JSON.parse(String(options.body || "{}")));
    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  throw new Error(`unexpected integration fetch: ${url}`);
};

const sql = (await import("../config/db.js")).default;
const connector = await import("./connector-pilot.js");

try {
  const email = `connector-${crypto.randomUUID()}@example.test`;
  const [user] = await sql`SELECT * FROM auth_register(${email}, ${"not-a-login-password-hash"})`;
  const issued = await connector.issueEnrollment({
    user: user.id,
    repositoryUrl: "ssh://git@192.168.10.7/project.git",
    branch: "main",
  });
  assert.equal(issued.userEmail, email);

  const keys = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const enrolled = await connector.enroll({
    code: issued.enrollmentCode,
    publicKey: keys.publicKey,
    repositoryUrl: issued.repository_url,
  });
  await assert.rejects(() => connector.enroll({
    code: issued.enrollmentCode,
    publicKey: keys.publicKey,
    repositoryUrl: issued.repository_url,
  }), /geçersiz veya süresi dolmuş/);

  const source = path.join(temp, "source");
  const bundlePath = path.join(temp, "repository.bundle");
  await execFileAsync("git", ["init", source]);
  await execFileAsync("git", ["-C", source, "config", "user.email", "connector@example.test"]);
  await execFileAsync("git", ["-C", source, "config", "user.name", "Connector Test"]);
  await writeFile(path.join(source, "README.md"), "connector pilot\n");
  await execFileAsync("git", ["-C", source, "add", "README.md"]);
  await execFileAsync("git", ["-C", source, "commit", "-m", "pilot"]);
  const { stdout } = await execFileAsync("git", ["-C", source, "rev-parse", "HEAD"]);
  const commit = stdout.trim();
  await execFileAsync("git", ["-C", source, "bundle", "create", bundlePath, "--all"]);
  const body = await readFile(bundlePath);
  const digest = crypto.createHash("sha256").update(body).digest("hex");
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.sign(
    null,
    Buffer.from(connector.signaturePayload(enrolled.id, timestamp, digest)),
    keys.privateKey,
  ).toString("base64url");
  const headers = {
    "x-connector-id": enrolled.id,
    "x-connector-timestamp": String(timestamp),
    "x-connector-digest": digest,
    "x-connector-signature": signature,
  };
  const authenticated = await connector.authenticateUpload(headers, body);
  await assert.rejects(() => connector.authenticateUpload(headers, body), /Tekrarlanan/);
  const result = await connector.acceptBundle(authenticated, body, { commit });
  assert.equal(result.commit, commit);
  const head = await connector.mirrorAsset(issued.cloneToken, "HEAD");
  assert.equal((await stat(head.file)).isFile(), true);

  const status = await connector.pilotStatus();
  assert.equal(status.last_commit, commit);
  assert.equal(status.user_email, email);
  const [plan] = await sql`SELECT id FROM plans WHERE kind = 'CONTAINER' ORDER BY sort_order LIMIT 1`;
  const [service] = await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${String(user.id)}, true)`;
    return tx`
      INSERT INTO services (
        user_id, plan_id, status, unit_price, app_quota,
        cpu_limit, memory_mb, disk_gb
      ) VALUES (
        ${user.id}, ${plan.id}, ${"ACTIVE"}, ${0}, ${1}, 2, 1024, 20
      ) RETURNING id
    `;
  });
  const deployment = await connector.attachDeployment({
    serviceId: service.id,
    coolifyAppUuid: "connector-test-app",
    name: "Connector Test",
    port: 3000,
  });
  assert.equal(deployment.source_provider, "CONNECTOR");
  assert.equal(deployment.auto_deploy, false);
  assert.ok(coolifyPatches.length >= 1, "connector must apply aggregate resource limits");
  assert.equal(coolifyPatches.at(-1).limits_cpus, "2");
  assert.equal(coolifyPatches.at(-1).limits_memory, "1024M");
  assert.equal(await connector.revokePilot(), true);
  await assert.rejects(() => connector.mirrorAsset(issued.cloneToken, "HEAD"), /hazır değil/);
  console.log("✓ connector pilot enrollment, signed sync, mirror and revoke passed");
} finally {
  global.fetch = originalFetch;
  await sql.end();
  await rm(temp, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Image scan integration test requires a local test database");
}
const { storeScan } = await import("../../scripts/ops/image-vuln-ingest.mjs");
const { reduceTrivyReport } = await import("./image-scan-report.js");
const { getDeploymentSecurity, PLATFORM_LAYER_NOTE } = await import("./image-scan.js");
const { default: appSql } = await import("../config/db.js");

const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD, max: 2 });
const userIds = [];
const makeUser = async () => {
  const [row] = await owner`INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${`scan-${crypto.randomUUID()}@example.test`}, 'test-only', 'user', 'ACTIVE', true) RETURNING id`;
  userIds.push(row.id);
  return row.id;
};
const makeDeployment = async (userId, name, buildPack = null) => {
  const app = crypto.randomBytes(12).toString("hex");
  const [svc] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency,
    cpu_limit, memory_mb, disk_gb, app_quota) VALUES (${userId}, 'container-basic', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 1) RETURNING id`;
  const [dep] = await owner`INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status, build_pack)
    VALUES (${svc.id}, ${userId}, ${name}, ${`https://github.com/example/${name}`}, ${app}, 'LIVE', ${buildPack}) RETURNING id`;
  return { id: dep.id, app };
};
const vuln = (id, pkg, fixed, severity) => ({ VulnerabilityID: id, PkgName: pkg, InstalledVersion: "1.0.0", FixedVersion: fixed, Severity: severity });
const report = { Results: [{ Class: "lang-pkgs", Type: "node-pkg", Packages: [{ Name: "next", Version: "14.0.0" }, { Name: "scan-owner-app", Version: "1.0.0" }],
  Vulnerabilities: [vuln("CVE-2024-1111", "next", "14.1.0", "CRITICAL"), vuln("CVE-2024-2222", "next", "", "LOW")] }] };

try {
  const alice = await makeUser();
  const bob = await makeUser();
  const a = await makeDeployment(alice, "scan-owner-app");
  const tag = `${a.app}:${"a".repeat(40)}`;
  const args = { app: a.app, tag, commit: "a".repeat(40) };

  assert.equal(await storeScan(owner, args, (d, excluded) => reduceTrivyReport(report, { excluded, buildPack: d.build_pack })), 1);
  // İdempotent: aynı imaj yeniden taranınca satır çoğalmaz.
  assert.equal(await storeScan(owner, args, (d, excluded) => reduceTrivyReport(report, { excluded, buildPack: d.build_pack })), 1);
  const rows = await owner`SELECT * FROM deployment_image_scans WHERE deployment_id = ${a.id}`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, alice, "tetikleyici sahibi dağıtımdan kopyalar");
  assert.equal(rows[0].critical_count, 1);
  assert.equal(rows[0].fixable_count, 1);
  assert.deepEqual(rows[0].cve_ids, ["CVE-2024-1111", "CVE-2024-2222"]);
  assert.ok(!JSON.stringify(rows[0].profile).includes("scan-owner-app"), "proje adı profile sızmaz");
  // Silinmiş/bilinmeyen uygulama sessizce atlanır.
  assert.equal(await storeScan(owner, { ...args, app: "z".repeat(24), tag: `${"z".repeat(24)}:abc1234` }, () => reduceTrivyReport(report)), 0);

  // API ucu mantığı: sahibi görür, başkası dağıtımı bulamaz.
  const mine = await getDeploymentSecurity(alice, a.id);
  assert.equal(mine.found, true);
  assert.deepEqual(mine.latest.counts, { critical: 1, high: 0, medium: 0, low: 1, unknown: 0 });
  assert.equal(mine.latest.top_findings[0].cve, "CVE-2024-1111");
  assert.equal(mine.latest.commit, "a".repeat(40));
  assert.deepEqual((await getDeploymentSecurity(bob, a.id)).found, false);
  const b = await makeDeployment(bob, "scan-bob-app");
  const none = await getDeploymentSecurity(bob, b.id);
  assert.deepEqual([none.found, none.latest], [true, null]);

  // RLS: başka kullanıcı satırı görmez, uygulama rolü yazamaz, bağlamsız bağlantı hiçbir şey görmez.
  const asApp = (userId, fn) => appSql.begin(async (tx) => {
    if (userId) await tx`SELECT set_config('app.user_id', ${userId}, true)`;
    return fn(tx);
  });
  assert.equal((await asApp(alice, (tx) => tx`SELECT 1 FROM deployment_image_scans`)).length, 1);
  assert.equal((await asApp(bob, (tx) => tx`SELECT 1 FROM deployment_image_scans`)).length, 0);
  assert.equal((await asApp(null, (tx) => tx`SELECT 1 FROM deployment_image_scans`)).length, 0);
  await assert.rejects(asApp(alice, (tx) => tx`INSERT INTO deployment_image_scans (deployment_id, user_id, image_tag) VALUES (${a.id}, ${alice}, 'x:y')`), { code: "42501" });
  await assert.rejects(asApp(alice, (tx) => tx`DELETE FROM deployment_image_scans`), { code: "42501" });
  // Nixpacks platform tabanı: müşteri sayıları ayrışır, platform tam saklanır, müşteri API'si yalnız tarafsız not döner.
  const diffIds = ["sha256:l0", "sha256:l1", "sha256:l2"];
  const nixReport = {
    Metadata: { ImageConfig: { created: "2026-11-17T10:05:00Z", config: { Env: ["NIXPACKS_PATH=/app/node_modules/.bin"] }, rootfs: { diff_ids: diffIds },
      history: [{ created: "2026-11-01T00:00:00Z", created_by: "ADD file in /" }, { created: "2026-11-17T10:00:00Z", created_by: "RUN nix-env -if .nixpacks/x.nix" }, { created: "2026-11-17T10:01:00Z", created_by: "COPY . /app" }] } },
    Results: [{ Class: "os-pkgs", Type: "ubuntu", Vulnerabilities: [{ ...vuln("CVE-2026-7001", "libc6", "1.1", "HIGH"), Layer: { DiffID: diffIds[0] } }] },
      { Class: "lang-pkgs", Type: "node-pkg", Packages: [{ Name: "next", Version: "14.0.0" }], Vulnerabilities: [{ ...vuln("CVE-2026-7002", "next", "14.1.0", "CRITICAL"), PkgPath: "app/node_modules/next/package.json", Layer: { DiffID: diffIds[2] } }] }] };
  const n = await makeDeployment(alice, "scan-nix-app", "nixpacks");
  const nixArgs = { app: n.app, tag: `${n.app}:${"b".repeat(40)}`, commit: "b".repeat(40) };
  const reduceFor = (d, excluded) => reduceTrivyReport(nixReport, { excluded, buildPack: d.build_pack });
  assert.equal(await storeScan(owner, nixArgs, reduceFor), 1);
  const nixMine = await getDeploymentSecurity(alice, n.id);
  assert.deepEqual(nixMine.latest.counts, { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 }, "platform bulgusu müşteri sayısında yok");
  assert.deepEqual(nixMine.latest.top_findings.map((f) => f.cve), ["CVE-2026-7002"]);
  assert.deepEqual(nixMine.latest.platform_layer, { managed: true, note: PLATFORM_LAYER_NOTE });
  assert.ok(!JSON.stringify(nixMine).includes("CVE-2026-7001"), "platform CVE'si müşteri yanıtında yok");
  assert.equal("platform" in nixMine.latest, false);
  const nixAdmin = await getDeploymentSecurity(alice, n.id, { admin: true });
  assert.deepEqual(nixAdmin.latest.platform.cve_ids, ["CVE-2026-7001"], "yönetici tam veriyi görür");
  assert.deepEqual(nixAdmin.latest.platform.counts, { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 });
  // Yönetici notu: taban tarihi (2026-11-01) 14 günden eski -> listelenir; taze eşikte listelenmez.
  const stale = await owner`SELECT * FROM admin_stale_platform_bases(14)`;
  assert.ok(stale.some((row) => row.deployment_id === n.id && row.age_days >= 14));
  assert.ok(!(await owner`SELECT * FROM admin_stale_platform_bases(3650)`).some((row) => row.deployment_id === n.id));
  // Aynı rapor Dockerfile uygulamasında platforma ayrışmaz.
  const d = await makeDeployment(alice, "scan-docker-app", "dockerfile");
  assert.equal(await storeScan(owner, { app: d.app, tag: `${d.app}:${"c".repeat(40)}`, commit: "c".repeat(40) }, reduceFor), 1);
  const dockerView = await getDeploymentSecurity(alice, d.id);
  assert.deepEqual(dockerView.latest.counts, { critical: 1, high: 1, medium: 0, low: 0, unknown: 0 });
  assert.equal(dockerView.latest.platform_layer, null);
  // Müşteri rolü (RLS) platform sütunlarını da kendi satırında okuyabilir ama müşteri kodu bunları seçmez: yönetici-dışı yol platform döndürmez.
  assert.equal((await getDeploymentSecurity(bob, n.id, { admin: true })).found, false, "başkasının dağıtımı");

  // Üst sınır kısıtı
  await assert.rejects(owner`INSERT INTO deployment_image_scans (deployment_id, user_id, image_tag, cve_ids) VALUES (${a.id}, ${alice}, 'big:tag', ${Array.from({ length: 51 }, (_, i) => `CVE-2024-${1000 + i}`)})`, { code: "23514" });
  // Dağıtım silinince taramalar da gider.
  await owner`DELETE FROM deployments WHERE id = ${a.id}`;
  assert.equal((await owner`SELECT 1 FROM deployment_image_scans WHERE deployment_id = ${a.id}`).length, 0);
  console.log("image-scan integration ok");
} finally {
  if (userIds.length) await owner`DELETE FROM users WHERE id = ANY(${userIds})`;
  await owner.end({ timeout: 5 });
  await appSql.end({ timeout: 5 });
}

// deployments.js Redis/zamanlayıcı tutamaçlarını açık bırakır; test bitince süreci kapat.
process.exit(0);

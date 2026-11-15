// Migration 128 client_ip_mode: sahiplik, uygunluk, doğrudan yazma koruması ve
// host uzlaştırıcısının okuduğu SQL. Yalnız geçici, loopback test DB'sinde çalışır;
// tüm değişiklikler işlem sonunda geri alınır.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test") throw Error("Test mode required");
const container = process.env.CLIENT_IP_MODE_TEST_PG_CONTAINER || process.env.PUBLIC_PORT_TEST_PG_CONTAINER || "codex-deployvera-free-test";
const database = process.env.CLIENT_IP_MODE_TEST_DB || process.env.PUBLIC_PORT_TEST_DB || "deployvera_freemium_release";
const fixture = JSON.parse(execFileSync("docker", ["inspect", container], { encoding: "utf8" }))[0];
const binding = fixture.NetworkSettings.Ports["5432/tcp"][0];
assert.equal(binding.HostIp, "127.0.0.1", "test DB must be loopback-only");

const fixtureRole = "codex_clientip_" + randomUUID().replaceAll("-", "").slice(0, 12);
const fixturePassword = randomUUID();
const ownerSql = text => execFileSync("docker", ["exec", "-i", container, "sh", "-lc", `exec psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d ${database}`], { input: text, encoding: "utf8" });
ownerSql(`CREATE ROLE ${fixtureRole} LOGIN SUPERUSER PASSWORD '${fixturePassword}';`);
const sql = postgres({ host: "127.0.0.1", port: Number(binding.HostPort), database, username: fixtureRole, password: fixturePassword, onnotice: () => {} });
const ROLLBACK = Symbol("rollback");

try {
  await sql.begin(async tx => {
    const [owner, manager, outsider] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [owner, manager, outsider])
      await tx`INSERT INTO users(id,email,password,status,email_verified) VALUES(${id},${id + "@example.invalid"},'not-a-real-login','ACTIVE',true)`;
    const service = async (user, status = "ACTIVE") => (await tx`INSERT INTO services(user_id,plan_id,label,status,billing_cycle,unit_price,currency,cpu_limit,memory_mb,disk_gb,app_quota) VALUES(${user},'container-pro','client ip test',${status},'MONTHLY',0,'TRY',1,512,10,20) RETURNING id`)[0].id;
    const deployment = async (user, serviceId, uuid = null, extra = {}) => (await tx`INSERT INTO deployments(user_id,service_id,name,repo_url,branch,port,status,coolify_app_uuid,build_pack,exposure) VALUES(${user},${serviceId},'client ip test','https://github.com/example/repo','main',3000,'LIVE',${uuid},${extra.buildPack ?? "nixpacks"},${extra.exposure ?? "PUBLIC"}) RETURNING id`)[0].id;
    const as = async (id, fn) => { await tx`SET LOCAL ROLE hosting_app`; await tx`SELECT set_config('app.user_id',${id},true)`; const result = await fn(); await tx`RESET ROLE`; return result; };
    const setMode = (user, dep, mode) => as(user, () => tx`SELECT deployment_client_ip_mode_set(${dep}::uuid, ${mode}::text) AS mode`).then(r => r[0].mode);
    const mode = async dep => (await tx`SELECT client_ip_mode FROM deployments WHERE id=${dep}`)[0].client_ip_mode;
    const rejects = (fn, message) => assert.rejects(tx.savepoint(fn), err => String(err.message).includes(message));

    const shared = await service(owner);
    await tx`INSERT INTO service_collaborators(service_id,user_id,granted_by) VALUES(${shared},${manager},${owner})`;
    const depA = await deployment(owner, shared, "fixture-clientip-a");
    // Migration 129: yeni dağıtımlar varsayılan olarak şeffaf yolda.
    assert.equal(await mode(depA), "TRANSPARENT", "default is TRANSPARENT (migration 129)");

    // Sahip ve ortak yönetici açıp kapatabilir; yabancı göremez/yazamaz.
    assert.equal(await setMode(owner, depA, "HEADER"), "HEADER");
    assert.equal(await setMode(owner, depA, "TRANSPARENT"), "TRANSPARENT");
    assert.equal(await mode(depA), "TRANSPARENT");
    assert.equal(await setMode(manager, depA, "HEADER"), "HEADER");
    assert.equal(await setMode(manager, depA, "TRANSPARENT"), "TRANSPARENT");
    await rejects(() => setMode(outsider, depA, "HEADER"), "CLIENT_IP_MODE_NOT_FOUND");
    await rejects(() => setMode(owner, depA, "PROXY"), "CLIENT_IP_MODE_INVALID");

    // hosting_app'in genel UPDATE yetkisi sütunu sonradan değiştiremez; ekleme
    // platform varsayılanıyla (uygulamanın normal dağıtım oluşturma yolu) çalışır.
    await rejects(() => as(owner, () => tx`UPDATE deployments SET client_ip_mode='HEADER' WHERE id=${depA}`), "CLIENT_IP_MODE_DIRECT_WRITE");
    const [appInserted] = await as(owner, () => tx`INSERT INTO deployments(user_id,service_id,name,repo_url,branch,port,status) VALUES(${owner},${shared},'x','https://github.com/example/repo','main',3000,'LIVE') RETURNING client_ip_mode`);
    assert.equal(appInserted.client_ip_mode, "TRANSPARENT", "app-role insert gets the platform default");
    // Diğer sütunların güncellenmesi etkilenmez.
    await as(owner, () => tx`UPDATE deployments SET name='renamed' WHERE id=${depA}`);

    // Uygunluk: compose, özel erişim, askıdaki hizmet TRANSPARENT açamaz; HEADER'a dönüş serbest.
    const compose = await deployment(owner, shared, "fixture-clientip-c", { buildPack: "dockercompose" });
    await rejects(() => setMode(owner, compose, "TRANSPARENT"), "CLIENT_IP_MODE_UNSUPPORTED");
    const priv = await deployment(owner, shared, "fixture-clientip-p", { exposure: "PRIVATE" });
    await rejects(() => setMode(owner, priv, "TRANSPARENT"), "CLIENT_IP_MODE_PRIVATE");
    const suspendedService = await service(owner, "SUSPENDED");
    const depS = await deployment(owner, suspendedService, "fixture-clientip-s");
    await rejects(() => setMode(owner, depS, "TRANSPARENT"), "CLIENT_IP_MODE_SERVICE_INACTIVE");
    assert.equal(await setMode(owner, depS, "HEADER"), "HEADER");

    // Host uzlaştırıcısının SQL'i: yalnız etkin, genel, APPLICATION, TRANSPARENT.
    const reconcilerSql = readFileSync(new URL("../../scripts/ops/service-web-client-ip-reconciler.sh", import.meta.url), "utf8").match(/<<'SQL'\n([\s\S]*?)\nSQL/)[1].replace(/\n\s*SELECT '__end__';\s*$/, "");
    const uuids = async () => (await tx.unsafe(reconcilerSql)).map(r => r.coolify_app_uuid);
    const depB = await deployment(owner, shared, "fixture-clientip-b");
    await tx`UPDATE deployments SET client_ip_mode='HEADER' WHERE id=${depB}`;
    assert.ok((await uuids()).includes("fixture-clientip-a"));
    assert.ok(!(await uuids()).includes("fixture-clientip-b"), "HEADER apps are not routed");
    // Compose uygulaması (ör. eski kayıt) owner ile TRANSPARENT yapılsa bile okunmaz.
    await tx`UPDATE deployments SET client_ip_mode='TRANSPARENT' WHERE id=${compose}`;
    assert.ok(!(await uuids()).includes("fixture-clientip-c"), "compose apps are never routed");
    // Sonradan PRIVATE yapılan veya askıya alınan uygulama yeni yoldan çıkar.
    await tx`UPDATE deployments SET exposure='PRIVATE' WHERE id=${depA}`;
    assert.ok(!(await uuids()).includes("fixture-clientip-a"), "private apps lose transparent routes");
    await tx`UPDATE deployments SET exposure='PUBLIC' WHERE id=${depA}`;
    await tx`UPDATE services SET status='SUSPENDED' WHERE id=${shared}`;
    assert.ok(!(await uuids()).includes("fixture-clientip-a"), "suspended services lose transparent routes");
    // Hizmet taşıması: durum güncel deployments.service_id'den okunur.
    const moved = await service(owner);
    await tx`UPDATE deployments SET service_id=${moved} WHERE id=${depA}`;
    assert.ok((await uuids()).includes("fixture-clientip-a"), "moved deployment follows its new service");
    assert.equal(depB.length, 36);

    // Tek komut geri dönüş (owner rolü).
    await tx`UPDATE deployments SET client_ip_mode = 'HEADER' WHERE client_ip_mode = 'TRANSPARENT'`;
    assert.equal((await uuids()).length, 0);

    throw ROLLBACK;
  });
} catch (error) {
  if (error !== ROLLBACK) throw error;
} finally {
  await sql.end();
  ownerSql(`DROP ROLE IF EXISTS ${fixtureRole};`);
}
console.log("PASS: client IP mode TRANSPARENT default + app-role insert, ownership/collaborator access, direct-write guard, eligibility, HEADER rollback, reconciler query");

// Migration 127 port yuvası: sahiplik, RLS, havuz seçimi, bekleme, kota ve
// host uzlaştırıcısının okuduğu SQL. Yalnız geçici, loopback test DB'sinde çalışır;
// tüm değişiklikler işlem sonunda geri alınır.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test") throw Error("Test mode required");
const container = process.env.PUBLIC_PORT_TEST_PG_CONTAINER || "codex-deployvera-free-test";
const database = process.env.PUBLIC_PORT_TEST_DB || "deployvera_freemium_release";
const fixture = JSON.parse(execFileSync("docker", ["inspect", container], { encoding: "utf8" }))[0];
const binding = fixture.NetworkSettings.Ports["5432/tcp"][0];
assert.equal(binding.HostIp, "127.0.0.1", "test DB must be loopback-only");

const fixtureRole = "codex_pubport_" + randomUUID().replaceAll("-", "").slice(0, 12);
const fixturePassword = randomUUID();
const ownerSql = text => execFileSync("docker", ["exec", "-i", container, "sh", "-lc", `exec psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d ${database}`], { input: text, encoding: "utf8" });
ownerSql(`CREATE ROLE ${fixtureRole} LOGIN SUPERUSER PASSWORD '${fixturePassword}';`);
const sql = postgres({ host: "127.0.0.1", port: Number(binding.HostPort), database, username: fixtureRole, password: fixturePassword, onnotice: () => {} });
const ROLLBACK = Symbol("rollback");

try {
  await sql.begin(async tx => {
    const [owner, manager, outsider, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of [owner, manager, outsider, other])
      await tx`INSERT INTO users(id,email,password,status,email_verified) VALUES(${id},${id + "@example.invalid"},'not-a-real-login','ACTIVE',true)`;
    const service = async (user, status = "ACTIVE") => (await tx`INSERT INTO services(user_id,plan_id,label,status,billing_cycle,unit_price,currency,cpu_limit,memory_mb,disk_gb,app_quota) VALUES(${user},'container-pro','port test',${status},'MONTHLY',0,'TRY',1,512,10,20) RETURNING id`)[0].id;
    const deployment = async (user, serviceId, uuid = null) => (await tx`INSERT INTO deployments(user_id,service_id,name,repo_url,branch,port,status,coolify_app_uuid) VALUES(${user},${serviceId},'port test','https://github.com/example/repo','main',25565,'LIVE',${uuid}) RETURNING id`)[0].id;
    // Hata durumunda RESET çalıştırılmaz: kapsayan savepoint geri alınınca SET LOCAL da geri döner.
    const as = async (id, fn) => { await tx`SET LOCAL ROLE hosting_app`; await tx`SELECT set_config('app.user_id',${id},true)`; const result = await fn(); await tx`RESET ROLE`; return result; };
    const assign = (user, dep, target = 25565, proto = "TCP") => as(user, () => tx`SELECT * FROM public_port_assign(${dep}::uuid, ${target}::integer, ${proto}::text)`).then(r => r[0]);
    const rejects = (fn, message) => assert.rejects(tx.savepoint(fn), err => String(err.message).includes(message));

    // Önceki test kalıntısı havuzu etkilemesin; işlem sonunda geri alınır.
    await tx`DELETE FROM public_port_allocations`;
    await tx`DELETE FROM public_port_cooldowns`;

    const sharedService = await service(owner);
    await tx`INSERT INTO service_collaborators(service_id,user_id,granted_by) VALUES(${sharedService},${manager},${owner})`;
    const depA = await deployment(owner, sharedService, "fixture-pubport-a");
    const depB = await deployment(owner, sharedService, "fixture-pubport-b");

    // Havuz en küçük boş porttan başlar; aynı dağıtımda tekrar çağrı portu korur.
    assert.deepEqual(await assign(owner, depA), { public_port: 21000, target_port: 25565, protocol: "TCP" });
    assert.deepEqual(await assign(owner, depA, 19132, "TCP_UDP"), { public_port: 21000, target_port: 19132, protocol: "TCP_UDP" });
    // Ortak yönetici paylaşılan hizmette yuva alabilir ve görebilir.
    assert.equal((await assign(manager, depB)).public_port, 21001);
    assert.equal((await as(manager, () => tx`SELECT deployment_id FROM public_port_allocations`)).length, 2);

    // Yabancı kullanıcı ne görebilir ne yazabilir; doğrudan tablo yazımı kapalı.
    assert.equal((await as(outsider, () => tx`SELECT deployment_id FROM public_port_allocations`)).length, 0);
    await rejects(() => assign(outsider, depA), "PUBLIC_PORT_NOT_FOUND");
    await rejects(() => as(outsider, () => tx`SELECT public_port_release(${depA}::uuid)`), "PUBLIC_PORT_NOT_FOUND");
    await rejects(() => as(owner, () => tx`INSERT INTO public_port_allocations(deployment_id,public_port,target_port,protocol) VALUES(${depA},21500,80,'TCP')`), "permission denied");
    await rejects(() => as(owner, () => tx`UPDATE public_port_allocations SET public_port=21999 WHERE deployment_id=${depA}`), "permission denied");

    // Geçersiz giriş SQL tarafında da reddedilir.
    await rejects(() => assign(owner, depA, 0), "PUBLIC_PORT_TARGET_INVALID");
    await rejects(() => assign(owner, depA, 80, "SCTP"), "PUBLIC_PORT_PROTOCOL_INVALID");

    // Özel (PRIVATE) ve Compose uygulamalara yuva verilmez.
    const depPrivate = await deployment(owner, sharedService);
    await tx`UPDATE deployments SET exposure='PRIVATE' WHERE id=${depPrivate}`;
    await rejects(() => assign(owner, depPrivate), "PUBLIC_PORT_PRIVATE");
    const depCompose = await deployment(owner, sharedService);
    await tx`UPDATE deployments SET build_pack='dockercompose' WHERE id=${depCompose}`;
    await rejects(() => assign(owner, depCompose), "PUBLIC_PORT_UNSUPPORTED");

    // Askıdaki hizmet yeni yuva alamaz.
    const suspendedService = await service(other, "SUSPENDED");
    const depSuspended = await deployment(other, suspendedService);
    await rejects(() => assign(other, depSuspended), "PUBLIC_PORT_SERVICE_INACTIVE");

    // Bırakılan port 24 saat beklemeye girer; bir sonraki tahsis onu atlar.
    assert.equal((await as(owner, () => tx`SELECT public_port_release(${depA}::uuid) AS released`))[0].released, true);
    assert.equal((await as(owner, () => tx`SELECT public_port_release(${depA}::uuid) AS released`))[0].released, false);
    const depC = await deployment(owner, sharedService);
    assert.equal((await assign(owner, depC)).public_port, 21002, "cooled-down port must not be reissued");
    await tx`UPDATE public_port_cooldowns SET released_at = now() - interval '25 hours' WHERE public_port = 21000`;
    const depD = await deployment(owner, sharedService);
    assert.equal((await assign(owner, depD)).public_port, 21000, "port returns to the pool after cooldown");

    // Dağıtım silinince yuva CASCADE ile kalkar ve beklemeye girer.
    await tx`DELETE FROM deployments WHERE id=${depC}`;
    assert.equal((await tx`SELECT count(*)::int AS n FROM public_port_cooldowns WHERE public_port=21002 AND released_at > now() - interval '1 minute'`)[0].n, 1);

    // Kota hizmet sahibine göre sayılır (en fazla 10 etkin yuva).
    const quotaService = await service(other);
    for (let i = 0; i < 10; i++) await assign(other, await deployment(other, quotaService));
    await rejects(async () => assign(other, await deployment(other, quotaService)), "PUBLIC_PORT_QUOTA");

    // Host uzlaştırıcısının SQL'i yalnız etkin hizmetlerin yuvalarını ve UUID'lerini döndürür.
    const reconcilerSql = readFileSync(new URL("../../scripts/ops/service-public-port-reconciler.sh", import.meta.url), "utf8").match(/<<'SQL'\n([\s\S]*?)\nSQL/)[1];
    const rows = await tx.unsafe(reconcilerSql);
    const rowB = rows.find(r => r.coolify_app_uuid === "fixture-pubport-b");
    assert.deepEqual({ public_port: rowB.public_port, target_port: rowB.target_port, protocol: rowB.protocol }, { public_port: 21001, target_port: 25565, protocol: "TCP" });
    assert.equal(rows.some(r => r.coolify_app_uuid === null), false, "rows without a provider UUID are skipped");
    // Başka hizmete taşınan dağıtım: askıya alma ve kota yeni hizmeti izler.
    const targetService = await service(owner);
    await tx`UPDATE deployments SET service_id=${targetService} WHERE id=${depB}`;
    await tx`UPDATE services SET status='SUSPENDED' WHERE id=${sharedService}`;
    assert.equal((await tx.unsafe(reconcilerSql)).some(r => r.coolify_app_uuid === "fixture-pubport-b"), true, "moved deployment follows its new active service");
    await tx`UPDATE services SET status='SUSPENDED' WHERE id=${targetService}`;
    assert.equal((await tx.unsafe(reconcilerSql)).some(r => r.coolify_app_uuid === "fixture-pubport-b"), false, "suspending the new service closes the moved slot");
    await tx`UPDATE services SET status='ACTIVE' WHERE id=${targetService}`;
    await tx`UPDATE deployments SET exposure='PRIVATE' WHERE id=${depB}`;
    assert.equal((await tx.unsafe(reconcilerSql)).some(r => r.coolify_app_uuid === "fixture-pubport-b"), false, "an app made PRIVATE later loses its DNAT rule");
    // Kota taşınan dağıtımın yeni sahibine sayılır.
    const movedQuotaService = await service(other);
    const depMoved = await deployment(owner, sharedService);
    await tx`UPDATE services SET status='ACTIVE' WHERE id=${sharedService}`;
    await assign(owner, depMoved);
    await tx`INSERT INTO service_collaborators(service_id,user_id,granted_by) VALUES(${movedQuotaService},${owner},${other})`;
    await tx`UPDATE deployments SET service_id=${movedQuotaService} WHERE id=${depMoved}`;
    const [{ n: otherSlots }] = await tx`SELECT count(*)::int AS n FROM public_port_allocations a JOIN deployments d ON d.id=a.deployment_id JOIN services s ON s.id=d.service_id WHERE s.user_id=${other}`;
    assert.equal(otherSlots, 11, "moved slot counts against the new service owner");

    throw ROLLBACK;
  });
} catch (error) {
  if (error !== ROLLBACK) throw error;
} finally {
  await sql.end();
  ownerSql(`DROP ROLE IF EXISTS ${fixtureRole};`);
}
console.log("PASS: public port pool ownership/RLS, collaborator access, stable reassign, cooldown, cascade, quota, reconciler query");

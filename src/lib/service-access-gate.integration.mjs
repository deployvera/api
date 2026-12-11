// db/234 RLS ortak-erişim kapısı: kapılı politikalar eski (yalnız service_collaborator_allowed) politikalarla
// AYNI satırları göstermeli/güncellettirmeli. Eski ifadeler işlem içinde geri kurulur, her kullanıcı için iki
// görünüm karşılaştırılır; tüm veri ve politika değişikliği sonunda geri alınır (ROLLBACK).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

const env = process.env;
if (env.NODE_ENV !== "test" || env.DB_HOST !== "127.0.0.1") throw Error("Disposable local test database required");
const owner = postgres({
  host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME,
  username: env.DB_OWNER_USER || env.DB_OWNER, password: env.DB_OWNER_PASSWORD, onnotice: () => {}, max: 1,
});

const OLD = {
  services: [["services_shared_read", "id"]],
  deployments: [["deployments_shared_read", "service_id"], ["deployments_service_manager_update", "service_id"]],
  invoices: [["invoices_shared_read", "service_id"]],
  managed_databases: [["managed_databases_shared_read", "service_id"]],
};
const rollback = Symbol("rollback");

try {
  await owner.begin(async (tx) => {
    const mk = async (label, status = "ACTIVE") => {
      const id = crypto.randomUUID();
      await tx`INSERT INTO users(id,email,password,status,email_verified) VALUES(${id},${`${label}-${id}@example.invalid`},'x',${status},true)`;
      return id;
    };
    const [own, mgr, susp, out] = [await mk("own"), await mk("mgr"), await mk("susp", "SUSPENDED"), await mk("out")];
    const svc = async (userId, label) => (await tx`INSERT INTO services(user_id,plan_id,label,status,unit_price) VALUES(${userId},'container-pro',${label},'ACTIVE',0) RETURNING id`)[0].id;
    const [a, b] = [await svc(own, "A"), await svc(own, "B")];
    const dep = async (userId, serviceId, name) => (await tx`INSERT INTO deployments(user_id,service_id,name) VALUES(${userId},${serviceId},${name}) RETURNING id`)[0].id;
    const [dOwn, dA2, dB] = [await dep(own, a, "own-on-A"), await dep(own, a, "own-on-A-2"), await dep(own, b, "own-on-B")];
    const inv = async (serviceId, n) => (await tx`INSERT INTO invoices(user_id,number,due_at,service_id,subtotal,tax_rate,tax_amount,total) VALUES(${own},${`T-${n}-${crypto.randomUUID().slice(0, 8)}`},now(),${serviceId},10,0,0,10) RETURNING id`)[0].id;
    const [iA, iB] = [await inv(a, "a"), await inv(b, "b")];
    // Ortak yönetici (mgr) adına açılmış kayıtlar OWNER'ın hizmetinde: sahip bunları yalnız "hizmet sahibi" kolu
    // (kapı kümesindeki sahip hizmetleri) ile görür/günceller; deployments_self/invoices_self (user_id = sahip) burada
    // geçerli DEĞİL. Sahip hizmetlerini kümeden düşüren mutant bu satırlarda yakalanır.
    // Sahiplik tetikleyicileri yalnız bu fixture eklemesi için kapatılır.
    await tx`SET LOCAL session_replication_role = replica`;
    const dMgr = (await tx`INSERT INTO deployments(user_id,service_id,name) VALUES(${mgr},${a},'mgr-created-on-A') RETURNING id`)[0].id;
    const iMgr = (await tx`INSERT INTO invoices(user_id,number,due_at,service_id,subtotal,tax_rate,tax_amount,total) VALUES(${mgr},${`T-m-${crypto.randomUUID().slice(0, 8)}`},now(),${a},10,0,0,10) RETURNING id`)[0].id;
    const mMgr = (await tx`INSERT INTO managed_databases(user_id,service_id,name,engine,database_name,username,password_encrypted) VALUES(${mgr},${a},'mgr-db','POSTGRESQL','db1','u1','x') RETURNING id`)[0].id;
    await tx`SET LOCAL session_replication_role = origin`;
    await tx`INSERT INTO service_collaborators(service_id,user_id,granted_by) VALUES(${a},${mgr},${own}),(${a},${susp},${own})`;
    // Hizmeti olmayan, başka kimliğe ait kayıtlar da gürültü olarak bulunsun.
    const noise = await mk("noise"); const nSvc = await svc(noise, "N"); await dep(noise, nSvc, "noise-dep");

    const mine = new Set([a, b, nSvc, dOwn, dA2, dB, dMgr, iA, iB, iMgr, mMgr]);
    const snapshot = async (userId) => {
      await tx`SET LOCAL ROLE hosting_app`;
      try {
        if (userId) await tx`SELECT set_config('app.user_id', ${userId}, true)`; else await tx`SELECT set_config('app.user_id', '', true)`;
        const ids = async (rows) => rows.map((r) => r.id).filter((id) => mine.has(id)).sort();
        const out = {
          services: await ids(await tx`SELECT id FROM services`),
          deployments: await ids(await tx`SELECT id FROM deployments`),
          invoices: await ids(await tx`SELECT id FROM invoices`),
          managedDatabases: await ids(await tx`SELECT id FROM managed_databases`),
        };
        await tx`SAVEPOINT upd`;
        out.updatable = (await tx`UPDATE deployments SET name = name WHERE id = ANY(${[dOwn, dA2, dB, dMgr]}::uuid[]) RETURNING id`).map((r) => r.id).sort();
        await tx`ROLLBACK TO SAVEPOINT upd`;
        return out;
      } finally { await tx`RESET ROLE`; }
    };
    const users = { own, mgr, susp, out, anonymous: null };
    const collect = async () => {
      const result = {};
      for (const [k, v] of Object.entries(users)) result[k] = await snapshot(v);
      return result;
    };

    const gated = await collect();
    for (const [table, list] of Object.entries(OLD)) for (const [policy, col] of list) {
      await tx.unsafe(`ALTER POLICY ${policy} ON ${table} USING (service_collaborator_allowed(${col}))`);
    }
    const legacy = await collect();

    assert.deepEqual(gated, legacy, "kapılı politikalar eski politikalarla aynı satırları vermeli");
    // Beklenen anlam (sağlama): işbirlikçi A'yı görür, B'yi görmez; askıdaki işbirlikçi hiçbir şey görmez.
    // Sahip: kendi hizmetindeki, ortak yönetici adına açılmış kayıtları görür ve günceller.
    assert.ok(gated.own.deployments.includes(dMgr), "sahip, işbirlikçinin açtığı dağıtımı görmeli");
    assert.ok(gated.own.invoices.includes(iMgr), "sahip, işbirlikçi adına kesilmiş faturayı görmeli");
    assert.deepEqual(gated.own.managedDatabases, [mMgr]);
    assert.ok(gated.own.updatable.includes(dMgr), "sahip deployments_service_manager_update ile günceller");
    assert.deepEqual(gated.mgr.managedDatabases, [mMgr]);
    assert.deepEqual(gated.mgr.services, [a].sort());
    assert.deepEqual(gated.mgr.deployments, [dOwn, dA2, dMgr].sort());
    assert.deepEqual(gated.mgr.invoices, [iA, iMgr].sort());
    assert.deepEqual(gated.mgr.updatable, [dOwn, dA2, dMgr].sort());
    assert.deepEqual(gated.own.services, [a, b].sort());
    for (const who of ["susp", "out", "anonymous"]) {
      assert.deepEqual(gated[who].services, [], `${who} hizmet görmemeli`);
      assert.deepEqual(gated[who].invoices, [], `${who} fatura görmemeli`);
      assert.deepEqual(gated[who].managedDatabases, [], `${who} veritabanı görmemeli`);
      assert.deepEqual(gated[who].updatable, [], `${who} dağıtım güncelleyememeli`);
    }

    // Kapı gerçekten devrede mi: yeni ifadeler geri yüklenince planda kapı işlevi görünmeli.
    const [{ def }] = await tx`SELECT pg_get_functiondef('service_access_candidate_ids'::regproc) AS def`;
    assert.match(def, /SECURITY DEFINER/);
    await tx.unsafe(`ALTER POLICY services_shared_read ON services USING (id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(id))`);
    await tx`SET LOCAL ROLE hosting_app`;
    const plan = (await tx`EXPLAIN SELECT id FROM services`).map((r) => r["QUERY PLAN"]).join("\n");
    await tx`RESET ROLE`;
    assert.match(plan, /service_access_candidate_ids/, "plan kapı işlevini içermeli");
    throw rollback;
  });
} catch (error) {
  if (error !== rollback) throw error;
} finally {
  await owner.end({ timeout: 2 });
}
console.log("✓ service-access gate integration");

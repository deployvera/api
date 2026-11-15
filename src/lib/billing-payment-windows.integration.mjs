import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const owner = postgres({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,user:process.env.DB_OWNER,password:process.env.DB_OWNER_PASSWORD});
const {createDeployment,control}=await import("./deployments.js");
const {runBillingCycle}=await import("./billing-cron.js");
const redis=(await import("../config/redis.js")).default;
const userIds=[];
async function user(role='user') {
 const [row]=await owner`INSERT INTO users(email,password,status,email_verified,role) VALUES(${`billing-${crypto.randomUUID()}@example.test`},'test-only','ACTIVE',true,${role}) RETURNING id`;
 userIds.push(row.id);return row.id;
}
async function fixture(cycle='MONTHLY',renewal=false,trial=false) {
 const uid=await user();
 const [s]=await owner`INSERT INTO services(user_id,plan_id,status,billing_cycle,unit_price,cpu_limit,memory_mb,disk_gb,app_quota,started_at,period_ends_at,is_trial)
 VALUES(${uid},'container-basic',${renewal?'ACTIVE':'PENDING'},${cycle},100,1,512,5,1,${renewal?new Date(Date.now()-86400000):null},${renewal?new Date(Date.now()+86400000):null},${trial}) RETURNING *`;
 const start=renewal?s.period_ends_at:new Date();const end=new Date(start);cycle==='YEARLY'?end.setFullYear(end.getFullYear()+1):end.setMonth(end.getMonth()+1);
 const [i]=await sql`SELECT * FROM invoice_create_for_service(${s.id},'Billing window test',100,20,7,${start},${end})`;
 return {s,i,uid};
}
const expire=async f=>owner`UPDATE invoices SET due_at=NOW()-interval '1 second' WHERE id=${f.i.id}`;
const status=async f=>(await owner`SELECT s.status AS service,i.status AS invoice FROM services s JOIN invoices i ON i.service_id=s.id WHERE i.id=${f.i.id}`)[0];
try {
 const admin=await user('admin');const customer=await user();
 for(const cycle of ['MONTHLY','YEARLY']) {
   const f=await fixture(cycle);
   assert.equal(f.i.billing_kind,'INITIAL');assert.equal(f.i.due_at-f.i.issued_at,48*3600000);
   assert.equal((await sql`SELECT * FROM billing_expire_initial_orders()`).some(r=>r.id===f.s.id),false);
   await expire(f);assert.equal((await sql`SELECT * FROM billing_expire_initial_orders()`).some(r=>r.id===f.s.id),true);
   assert.deepEqual(await status(f),{service:'CANCELLED',invoice:'CANCELLED'});
   assert.equal((await sql`SELECT invoice_mark_paid(${f.i.id},'BANK_TRANSFER','ADMIN_MANUAL','late') AS changed`)[0].changed,false);
 }
 console.log('✓ monthly/yearly initial invoices expire after 48h; cancellation cannot be revived by a late confirmation');
 for(const cycle of ['MONTHLY','YEARLY']) {
   const f=await fixture(cycle,true);
   assert.equal(f.i.billing_kind,'RENEWAL');assert.equal(f.i.due_at-f.s.period_ends_at,24*3600000);
   await expire(f);assert.equal((await sql`SELECT * FROM billing_expire_initial_orders()`).some(r=>r.id===f.s.id),false);
   assert.equal((await sql`SELECT billing_suspend_invoice(${f.i.id}) AS changed`)[0].changed,true);
   assert.deepEqual(await status(f),{service:'SUSPENDED',invoice:'UNPAID'});
   await assert.rejects(sql`SELECT * FROM admin_mark_invoice_paid(${customer},${f.i.id},'test-reference')`,/ADMIN_REQUIRED/);
   await sql`SELECT * FROM admin_mark_invoice_paid(${admin},${f.i.id},'test-reference')`;
   assert.deepEqual(await status(f),{service:'ACTIVE',invoice:'PAID'});
   assert.equal((await sql`SELECT billing_suspend_invoice(${f.i.id}) AS changed`)[0].changed,false);
   await assert.rejects(sql`SELECT * FROM admin_mark_invoice_unpaid(${customer},${f.i.id},'wrong transfer')`,/ADMIN_REQUIRED/);
   await sql`SELECT * FROM admin_mark_invoice_unpaid(${admin},${f.i.id},'wrong transfer')`;
   assert.deepEqual(await status(f),{service:'SUSPENDED',invoice:'UNPAID'});
   const [p]=await owner`SELECT * FROM payments WHERE invoice_id=${f.i.id}`;
   assert.equal(p.status,'VOIDED');assert.equal(p.voided_by,admin);assert.equal(p.voided_reason,'wrong transfer');
   const [svc]=await owner`SELECT period_ends_at FROM services WHERE id=${f.s.id}`;assert.equal(+svc.period_ends_at,+f.i.period_start);
   await sql`SELECT * FROM admin_mark_invoice_paid(${admin},${f.i.id},'correct-reference')`;
   assert.equal((await owner`SELECT count(*)::int AS n FROM payments WHERE invoice_id=${f.i.id} AND status='SUCCEEDED'`)[0].n,1);
 }
 console.log('✓ renewals use period end +24h, suspend without cancellation, and manual corrections retain payment audit history');
 const initial=await fixture();await sql`SELECT * FROM admin_mark_invoice_paid(${admin},${initial.i.id},'initial-reference')`;
 await sql`SELECT * FROM admin_mark_invoice_unpaid(${admin},${initial.i.id},'incorrect confirmation')`;
 assert.deepEqual(await status(initial),{service:'PENDING',invoice:'UNPAID'});
 assert.equal((await owner`SELECT started_at FROM services WHERE id=${initial.s.id}`)[0].started_at,null);
 const card=await fixture();await sql`SELECT invoice_mark_paid(${card.i.id},'CREDIT_CARD','IYZICO','test')`;
 await assert.rejects(sql`SELECT * FROM admin_mark_invoice_unpaid(${admin},${card.i.id},'incorrect')`,/MANUAL_PAYMENT_REQUIRED/);
 const free=await fixture();await owner`UPDATE invoices SET subtotal=0,tax_amount=0,total=0 WHERE id=${free.i.id}`;await expire(free);
 assert.equal((await sql`SELECT * FROM billing_expire_initial_orders()`).some(r=>r.id===free.s.id),false);
 const trial=await fixture('MONTHLY',true,true);assert.equal(trial.i.due_at-trial.s.period_ends_at,24*3600000);
 const debt=await fixture('MONTHLY',true);await expire(debt);
 await assert.rejects(createDeployment(debt.uid,debt.s.id,{name:'blocked'}),{code:'SERVICE_INACTIVE'});
 const [deployment]=await owner`INSERT INTO deployments(user_id,service_id,name,status,coolify_app_uuid) VALUES(${debt.uid},${debt.s.id},'Debt guard test','STOPPED',${crypto.randomUUID()}) RETURNING id`;
 for (const action of ['start','restart']) await assert.rejects(control(debt.uid,deployment.id,action),{code:'SERVICE_SUSPENDED'});
 const pending=await fixture();await expire(pending);
 await runBillingCycle();
 assert.deepEqual(await status(pending),{service:'CANCELLED',invoice:'CANCELLED'});
 assert.deepEqual(await status(debt),{service:'SUSPENDED',invoice:'UNPAID'});
 console.log('✓ real billing cycle applies both policies; overdue debt blocks container creation/start/restart before the cron');
 // Yalnız sorgu sınanır: bu satırlar runBillingCycle'dan sonra eklenir ki test Coolify'a durdurma çağrısı yapmasın.
 const cancelledService=async(periodEndsAt,deploymentStatus='LIVE')=>{
   const uid=await user();
   const [s]=await owner`INSERT INTO services(user_id,plan_id,status,billing_cycle,unit_price,cpu_limit,memory_mb,disk_gb,app_quota,started_at,period_ends_at,cancelled_at)
   VALUES(${uid},'container-basic','CANCELLED','MONTHLY',100,1,512,5,1,NOW()-interval '40 days',${periodEndsAt},NOW()-interval '35 days') RETURNING id`;
   await owner`INSERT INTO deployments(user_id,service_id,name,status,coolify_app_uuid) VALUES(${uid},${s.id},'Cancelled period test',${deploymentStatus},${crypto.randomUUID()})`;
   return s.id;
 };
 const ended=await cancelledService(new Date(Date.now()-86400000));
 const stillPaid=await cancelledService(new Date(Date.now()+86400000));
 const noPeriod=await cancelledService(null);
 const alreadyStopped=await cancelledService(new Date(Date.now()-86400000),'STOPPED');
 const stopIds=(await sql`SELECT id FROM billing_resources_to_stop()`).map(r=>r.id);
 assert.equal(stopIds.includes(ended),true);
 assert.equal(stopIds.includes(noPeriod),true);
 assert.equal(stopIds.includes(stillPaid),false);
 assert.equal(stopIds.includes(alreadyStopped),false);
 console.log('✓ cancelled services stop once the paid period ends; a still-paid period keeps running and stopped resources are not retried');
 console.log('✓ initial correction blocks access, card payments cannot be falsely reversed, free services and trial deadlines are preserved');
} finally {
 await owner`DELETE FROM payments WHERE user_id=ANY(${userIds}::uuid[])`;
 await owner`DELETE FROM invoices WHERE user_id=ANY(${userIds}::uuid[])`;
 await owner`DELETE FROM services WHERE user_id=ANY(${userIds}::uuid[])`;
 await owner`DELETE FROM users WHERE id=ANY(${userIds}::uuid[])`;
 await Promise.all([owner.end(),sql.end(),redis.quit()]);
}

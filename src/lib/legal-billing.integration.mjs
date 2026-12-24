import assert from 'node:assert/strict';import crypto from 'node:crypto';import postgres from 'postgres';import fs from 'node:fs';import{legalPolicies,validateLegalAcceptance,recordLegalAcceptance}from './legal-acceptance.js';
if(process.env.NODE_ENV!=='test'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='deployvera_freemium_release')throw Error('Disposable local database required');
const sql=postgres({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),username:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME});const ids=[];
const asUser=(id,fn)=>sql.begin(async tx=>{await tx`SET LOCAL ROLE hosting_app`;await tx`SELECT set_config('app.user_id',${id},true)`;return fn(tx)});
try{
 for(let i=0;i<2;i++){const[u]=await sql`INSERT INTO users(email,password,status,email_verified)VALUES(${`legal-${crypto.randomUUID()}@example.test`},'fixture','ACTIVE',true)RETURNING id`;ids.push(u.id)}
 const[owner,other]=ids;const acceptance=validateLegalAcceptance({version:legalPolicies.version,accepted:true},'SERVICE_FREE');
 await assert.rejects(asUser(owner,async tx=>{const[s]=await tx`SELECT * FROM public_free_service_create(NULL)`;await recordLegalAcceptance(tx,owner,'SERVICE_FREE',acceptance,s.id);throw Error('force rollback')}),/force rollback/);
 assert.equal((await sql`SELECT count(*)::int n FROM services WHERE user_id=${owner}`)[0].n,0);
 const service=await asUser(owner,async tx=>{const[s]=await tx`SELECT * FROM public_free_service_create(NULL)`;await recordLegalAcceptance(tx,owner,'SERVICE_FREE',acceptance,s.id);await recordLegalAcceptance(tx,owner,'SERVICE_FREE',acceptance,s.id);return s});
 const rows=await asUser(owner,tx=>tx`SELECT * FROM legal_acceptances`);assert.equal(rows.length,1);assert.equal(rows[0].policy_version,legalPolicies.version);assert.equal(rows[0].documents[0].sha256,acceptance.documents[0].sha256);assert.ok(rows[0].accepted_at);assert.equal(rows[0].metadata.termsAccepted,true);
 assert.equal((await asUser(other,tx=>tx`SELECT * FROM legal_acceptances`)).length,0);
 await assert.rejects(asUser(owner,tx=>tx`DELETE FROM legal_acceptances WHERE service_id=${service.id}`),/permission denied/);
 // Multiple service receipts remain intact when their services are removed.
 const paid=validateLegalAcceptance({version:legalPolicies.version,accepted:true},'SERVICE_PAID');
 const temporary=[];
 for(let i=0;i<2;i++){
  const[s]=await sql`INSERT INTO services(user_id,plan_id,status,billing_cycle,unit_price,currency,cpu_limit,memory_mb,disk_gb,app_quota,discount_percent) VALUES(${owner},'container-standard','PENDING','MONTHLY',249,'TRY',3,6144,15,6,0) RETURNING id`;temporary.push(s.id);
  await asUser(owner,tx=>recordLegalAcceptance(tx,owner,'SERVICE_PAID',paid,s.id));
 }
 for(const id of temporary)await sql`DELETE FROM services WHERE id=${id}`;
 assert.equal((await asUser(owner,tx=>tx`SELECT * FROM legal_acceptances WHERE context='SERVICE_PAID' AND service_id IS NULL`)).length,2);
 const[before]=await sql`SELECT * FROM admin_counts()`;const inserted=[];
 for(const[status,total,cancelled]of[['UNPAID',100,false],['CANCELLED',900,true],['UNPAID',800,true],['UNPAID',0,false]]){const[i]=await sql`INSERT INTO invoices(user_id,number,status,subtotal,tax_rate,tax_amount,total,currency,issued_at,due_at,cancelled_at)VALUES(${owner},${'LEGAL-'+crypto.randomUUID()},${status},${total},0,0,${total},'TRY',NOW(),NOW()-interval '2 days',${cancelled?new Date():null})RETURNING id`;inserted.push(i.id)}
 const[after]=await sql`SELECT * FROM admin_counts()`;assert.equal(Number(after.outstanding)-Number(before.outstanding),100);assert.equal(Number(after.unpaid_invoices)-Number(before.unpaid_invoices),1);assert.equal(Number(after.overdue_invoices)-Number(before.overdue_invoices),1);
 const list=await sql`SELECT * FROM admin_list_invoices(1000,0,NULL)`;assert.ok(list.some(i=>i.id===inserted[0]));for(const id of inserted.slice(1))assert.equal(list.some(i=>i.id===id),false);
 const history=await sql`SELECT * FROM admin_list_invoices(1000,0,'CANCELLED')`;assert.ok(history.some(i=>i.id===inserted[1]),'cancelled invoices remain in explicit audit history');
 console.log('PASS: atomic immutable consent receipt, tenant isolation, cancelled/zero invoices excluded from receivables and default list; explicit cancelled history retained');
}finally{for(const id of ids){await sql`DELETE FROM invoices WHERE user_id=${id}`;await sql`DELETE FROM users WHERE id=${id}`};await sql.end()}

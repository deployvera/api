import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import fs from 'node:fs';
import vm from 'node:vm';
if(process.env.NODE_ENV!=='test'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='deployvera_freemium_release')throw Error('Disposable local test database required');
const sql=postgres({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),username:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME});
const ids=[];
const asUser=(id,fn)=>sql.begin(async tx=>{await tx`SET LOCAL ROLE hosting_app`;await tx`SELECT set_config('app.user_id',${id},true)`;return fn(tx)});
const source=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
class DeployError extends Error{constructor(code,message){super(message);this.code=code}}
const reserve=vm.runInNewContext('('+source.match(/(async function reserveCapacity[\s\S]*?)\nasync function releaseCapacity/)[1]+')',{withUser:asUser,DeployError});
try{
 for(const verified of [true,false]){const[u]=await sql`INSERT INTO users(email,password,status,email_verified)VALUES(${`free-${crypto.randomUUID()}@example.test`},'fixture','ACTIVE',${verified})RETURNING id`;ids.push(u.id)}
 const[owner,other]=ids;
 await assert.rejects(asUser(other,tx=>tx`SELECT * FROM public_free_service_create(NULL)`),/FREE_EMAIL_REQUIRED/);
 const claims=await Promise.all(Array.from({length:6},()=>asUser(owner,tx=>tx`SELECT * FROM public_free_service_create('Permanent free')`)));
 assert.equal(new Set(claims.map(r=>r[0].id)).size,1,'atomic one free service per verified account');
 const service=claims[0][0];assert.equal(service.status,'ACTIVE');assert.equal(service.app_quota,1);assert.equal(Number(service.cpu_limit),0.5);assert.equal(service.memory_mb,512);assert.equal(service.disk_gb,2);assert.equal(Number(service.unit_price),0);assert.equal(service.is_trial,false);assert.equal(service.period_ends_at,null);
 assert.equal((await sql`SELECT count(*)::int n FROM invoices WHERE user_id=${owner}`)[0].n,0,'no invoice, card or billing event');
 // Migration 130 resources + migration 143 prices: [vCPU, RAM MB, disk GB, apps, TRY, TRY yearly, USD, USD yearly, EUR, EUR yearly].
 const catalogue={'container-free':[0.5,512,2,1,0,0,0,0,0,0],'container-basic':[1,1024,5,3,190,165.83,7,5.83,6.5,5.42],'container-standard':[2,2048,10,6,399,332.5,15,12.5,14,11.67],'container-pro':[4,4096,20,10,899,749.17,35,29.17,32,26.67]};
 const plans=await sql`SELECT * FROM plans WHERE id=ANY(${Object.keys(catalogue)})`;assert.equal(plans.length,4);
 for(const plan of plans)assert.deepEqual([plan.cpu_limit,plan.memory_mb,plan.disk_gb,plan.app_quota,plan.monthly_price,plan.yearly_price,plan.monthly_price_usd,plan.yearly_price_usd,plan.monthly_price_eur,plan.yearly_price_eur].map(Number),catalogue[plan.id],plan.id);
 assert.equal((await sql`SELECT active FROM plans WHERE id='container-basic'`)[0].active,true);
 await sql`UPDATE services SET started_at=NOW()-interval '1 year' WHERE id=${service.id}`;
 const due=await sql`SELECT * FROM billing_services_due(365)`;assert.equal(due.some(s=>s.id===service.id),false,'permanent free service does not renew into an invoice');
 const attempts=await Promise.allSettled(Array.from({length:6},()=>reserve(owner,service)));
 assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1,'one concurrent deployment slot');
 for(const r of attempts.filter(r=>r.status==='rejected'))assert.equal(r.reason.code,'QUOTA_EXCEEDED');
 await sql`DELETE FROM deployment_capacity_reservations WHERE service_id=${service.id}`;
 for(let i=0;i<1;i++)await asUser(owner,tx=>tx`INSERT INTO deployments(service_id,user_id,name,repo_url,branch,port,status)VALUES(${service.id},${owner},${'app-'+i},'https://github.com/example/app','main',3000,'QUEUED')`);
 await assert.rejects(reserve(owner,service),{code:'QUOTA_EXCEEDED'});
 assert.equal((await asUser(other,tx=>tx`SELECT * FROM services WHERE id=${service.id}`)).length,0,'tenant isolation');
 console.log('PASS: permanent single-app free, migration 130/134 catalogue, no invoice/expiry/renewal, atomic activation, single-app quota, tenant isolation');
}finally{for(const id of ids)await sql`DELETE FROM users WHERE id=${id}`;await sql.end()}

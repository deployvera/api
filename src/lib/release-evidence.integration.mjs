import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
if(process.env.NODE_ENV!=='test'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='deployvera_freemium_release')throw Error('Disposable local database required');
const db=postgres({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),username:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME});
try { await db.begin(async tx=>{
 const ids=[];for(let i=0;i<2;i++){const[u]=await tx`INSERT INTO users(email,password,status,email_verified)VALUES(${`release-${crypto.randomUUID()}@example.test`},'fixture','ACTIVE',true)RETURNING id,email`;ids.push(u);}
 const [owner,customer]=ids;
 for(const [user,ago] of [[customer,'1 minute'],[owner,'0 minutes']])await tx`INSERT INTO user_activity_events(user_id,actor_email,actor_role,action,success,http_status,method,route,created_at)VALUES(${user.id},${user.email},'user','DEPLOYMENT_CREATE',true,201,'POST','/deployments',NOW()-${ago}::interval)`;
 await tx`SET LOCAL ROLE hosting_app`;
 const feed=await tx`SELECT * FROM admin_list_activity_filtered(1,${owner.id},0)`;
 assert.equal(feed[0].actor_id,customer.id,'self exclusion must happen before LIMIT');
 assert.equal((await tx`SELECT * FROM admin_list_activity_filtered(1,NULL,0)`)[0].actor_id,owner.id);
 const next=await tx`SELECT * FROM admin_list_activity_filtered(1,NULL,1)`;assert.equal(next[0].actor_id,customer.id);
 await tx`RESET ROLE`;
 throw Error('fixture rollback');
 }).catch(e=>{if(e.message!=='fixture rollback')throw e});console.log('✓ audit excludes own activity before pagination, without deleting evidence');
} finally {await db.end()}

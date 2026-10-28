import assert from 'node:assert/strict';import crypto from 'node:crypto';import postgres from 'postgres';
if(process.env.NODE_ENV!=='test'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='deployvera_freemium_release')throw Error('Disposable local database required');
const {getProfile}=await import('./profile.js');const {default:appDb}=await import('../config/db.js');
const owner=postgres({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),username:'tiramisu',password:'fixture-owner-local',database:process.env.DB_NAME});const ids=[];
try{for(const discount of[50,0]){const[u]=await owner`INSERT INTO users(email,password,status,email_verified,founder_discount_percent)VALUES(${`profile-${crypto.randomUUID()}@example.test`},'fixture','ACTIVE',true,${discount})RETURNING id`;ids.push(u.id)}
 const first=await getProfile(ids[0]);const second=await getProfile(ids[1]);assert.equal(first.discount_percent,50);assert.equal(second.discount_percent,0);assert.equal(second.id,ids[1]);assert.notEqual(first.id,second.id);console.log('✓ real /me profile query reads the earned founder discount under tenant RLS');
}finally{for(const id of ids)await owner`DELETE FROM users WHERE id=${id}`;await appDb.end();await owner.end()}

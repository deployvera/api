import assert from'node:assert/strict';import{readFileSync}from'node:fs';import{runInNewContext}from'node:vm';
import{managedDatabaseUri}from'./managed-database.js';
const source=readFileSync(new URL('./managed-databases.js',import.meta.url),'utf8').match(/export (async function managedDatabaseConnection[\s\S]*?)\n\/\*\* Yönetilen MongoDB/)[1];
const row={engine:'POSTGRESQL',service_status:'ACTIVE',coolify_uuid:'fixture-pg',username:'app@user',database_name:'app database',password_encrypted:'fixture-only'};
for(const uri of ['http://wrong:5432','postgresql://wrong:5432/db','postgres://provider:p%40ss%3Aword@old-host:9999/wrong-db','postgresql://provider@host/db',null]){
 let decrypts=0;const fn=runInNewContext(`(${source})`,{URL,console,managedDatabaseUri,ManagedDatabaseError:Error,findOwn:async()=>row,coolify:{getManagedDatabase:async()=>({internal_db_url:uri})},decrypt:()=>{decrypts++;return'fallback:p@ss/#'}});
 const result=await fn('owner','database');const parsed=new URL(result.uri);
 assert.equal(parsed.protocol,'postgresql:');assert.equal(parsed.hostname,'dv-fixture-pg');assert.equal(parsed.port,'5432');assert.equal(decodeURIComponent(parsed.pathname.slice(1)),row.database_name);assert.ok(parsed.username&&parsed.password);assert.equal(result.variable,'DATABASE_URL');
 const valid=uri?.startsWith('postgres://provider:');assert.equal(decrypts,valid?0:1);assert.equal(decodeURIComponent(parsed.password),valid?'p@ss:word':'fallback:p@ss/#');
}
// Redis: the provider URL is used when it carries a password; otherwise the stored password is used with the default user.
const redisRow={...row,engine:'REDIS',username:'default',database_name:'cache'};
for(const uri of ['redis://default:from%40coolify@old-host:9999/5','redis://:only-pass@old-host:6379','redis://default@old-host:6379','postgres://u:p@h:5432/x',null]){
 let decrypts=0;const fn=runInNewContext(`(${source})`,{URL,console,managedDatabaseUri,ManagedDatabaseError:Error,findOwn:async()=>redisRow,coolify:{getManagedDatabase:async()=>({internal_db_url:uri})},decrypt:()=>{decrypts++;return'fallback:p@ss'}});
 const result=await fn('owner','database');const parsed=new URL(result.uri);
 assert.equal(parsed.protocol,'redis:');assert.equal(parsed.hostname,'dv-fixture-pg');assert.equal(parsed.port,'6379');assert.equal(parsed.pathname,'/0');assert.equal(result.variable,'REDIS_URL');
 const valid=uri?.startsWith('redis://default:from')||uri?.startsWith('redis://:only');assert.equal(decrypts,valid?0:1);
 assert.equal(decodeURIComponent(parsed.password),uri?.startsWith('redis://default:from')?'from@coolify':uri?.startsWith('redis://:only')?'only-pass':'fallback:p@ss');
 assert.equal(parsed.username,valid&&uri.startsWith('redis://:only')?'':'default');
}
// A row whose credentials cannot be produced stays "pending" instead of leaking a half-built URL.
{const fn=runInNewContext(`(${source})`,{URL,console,managedDatabaseUri,ManagedDatabaseError:class extends Error{constructor(code,message){super(message);this.code=code}},findOwn:async()=>redisRow,coolify:{getManagedDatabase:async()=>({})},decrypt:()=>''});
 await assert.rejects(fn('owner','database'),{code:'DATABASE_CONNECTION_PENDING'});}
let reads=0;const denied=runInNewContext(`(${source})`,{console,managedDatabaseUri,ManagedDatabaseError:Error,findOwn:async()=>{throw Error('denied')},coolify:{getManagedDatabase:async()=>{reads++}}});await assert.rejects(denied('other','database'));assert.equal(reads,0);
console.log('PASS copied PostgreSQL URIs: complete credentials, encoding, canonical protocol/host/port/database, invalid provider fallback, Redis URLs and access before provider reads');

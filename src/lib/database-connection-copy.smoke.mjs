import assert from'node:assert/strict';import{readFileSync}from'node:fs';import{runInNewContext}from'node:vm';
const row={engine:'POSTGRESQL',service_status:'ACTIVE',coolify_uuid:'fixture-pg',username:'app@user',database_name:'app database',password_encrypted:'fixture-only'};
for(const uri of ['http://wrong:5432','postgresql://wrong:5432/db','postgres://provider:p%40ss%3Aword@old-host:9999/wrong-db','postgresql://provider@host/db',null]){
 const result=await fn('owner','database');const parsed=new URL(result.uri);
 assert.equal(parsed.protocol,'postgresql:');assert.equal(parsed.hostname,'dv-fixture-pg');assert.equal(parsed.port,'5432');assert.equal(decodeURIComponent(parsed.pathname.slice(1)),row.database_name);assert.ok(parsed.username&&parsed.password);assert.equal(result.variable,'DATABASE_URL');
 const valid=uri?.startsWith('postgres://provider:');assert.equal(decrypts,valid?0:1);assert.equal(decodeURIComponent(parsed.password),valid?'p@ss:word':'fallback:p@ss/#');
}

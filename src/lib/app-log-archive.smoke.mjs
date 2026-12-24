// Kalıcı log uçları: sahiplik, yeniden doğrulama, girdi doğrulama, sayfalama, maskeleme.
import { appSource } from "./app-source.test-helper.mjs";
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import express from 'express';
import {registerLogArchiveRoutes} from './app-log-archive.js';
import {WorkspaceError} from './broker-client.js';
import {shareRoleAllows,deploymentSubpath} from './deployment-share-policy.js';

const id='11111111-1111-1111-1111-111111111111';
const calls=[];let failure;let row={coolify_app_uuid:'appuuid1234'};
const app=express();const router=express.Router();
const auth=(req,res,next)=>{if(!req.headers['x-user'])return res.status(401).end();req.user={id:req.headers['x-user']};next();};
const reauth=(req,res,next)=>req.headers['x-account-reauth']?next():res.status(401).json({code:'ACCOUNT_REAUTH_REQUIRED'});
registerLogArchiveRoutes(router,{
  guards:[auth,reauth],
  resourceUserId:req=>req.user.id,
  findDeployment:async(userId,deploymentId)=>userId==='owner'&&deploymentId===id?{...row,created_at:'2026-12-01T12:00:00Z'}:undefined,
  request:async(path,body)=>{
    calls.push({path,...body});
    if(failure)throw failure;
    if(body.action==='days')return{before:null,days:[{day:'2026-12-21',containers:[{name:'appuuid1234-1',image:'appuuid1234:0123456789abcdef',first:'a',last:'b'}]}]};
    return{cursor:body.cursor?null:'appuuid1234-1:0:120',lines:[{container:'appuuid1234-1',time:'t',stream:'stdout',text:'API_TOKEN=hunter2'}]};
  },
});
app.use('/api',router);
const server=app.listen(0);
const base=`http://127.0.0.1:${server.address().port}/api/deployments`;
const get=async(path,headers={'x-user':'owner','x-account-reauth':'ok'})=>{const res=await fetch(base+path,{headers});return{status:res.status,body:await res.json().catch(()=>null)};};

for(const path of [`/${id}/log-archive`,`/${id}/log-archive/2026-12-21`]){
  assert.equal((await get(path,{})).status,401);
  assert.equal((await get(path,{'x-user':'owner'})).body.code,'ACCOUNT_REAUTH_REQUIRED');
  const other=await get(path,{'x-user':'intruder','x-account-reauth':'ok'});
  assert.equal(other.status,404);assert.equal(other.body.code,'DEPLOYMENT_NOT_FOUND');
}
assert.equal(calls.length,0,'yetkisiz istek aracı servise gitmez');

const days=await get(`/${id}/log-archive?app=otheruuid`);
assert.equal(days.body.days[0].containers[0].commit,'0123456789abcdef');
assert.equal(calls.at(-1).app,'appuuid1234','uuid yalnız satırdan');
assert.equal(calls.at(-1).since,'2026-12-01T12:00:00.000Z');

const first=await get(`/${id}/log-archive/2026-12-21`);
assert.equal(first.body.cursor,'appuuid1234-1:0:120');
assert.equal(first.body.lines[0].text,'API_TOKEN=[REDACTED]');
const second=await get(`/${id}/log-archive/2026-12-21?cursor=${encodeURIComponent(first.body.cursor)}`);
assert.equal(calls.at(-1).cursor,first.body.cursor);assert.equal(second.body.cursor,null);

// Motor: geçiş yapmış projede iki anahtar, yalnız motorda doğmuş projede iş yükü adı gider.
assert.equal('engine' in calls.at(-1),false);
row={coolify_app_uuid:'appuuid1234',engine_workload_id:'dv-0123456789ab'};
await get(`/${id}/log-archive?engine=dv-ffffffffffff`);
assert.deepEqual([calls.at(-1).app,calls.at(-1).engine],['appuuid1234','dv-0123456789ab']);
row={coolify_app_uuid:null,engine_workload_id:'dv-0123456789ab'};
await get(`/${id}/log-archive/2026-12-21`);
assert.deepEqual([calls.at(-1).app,calls.at(-1).engine],['dv-0123456789ab',undefined]);

const before=calls.length;
for(const path of [`/${id}/log-archive/2026-13-01`,`/${id}/log-archive/..%2F..`,`/${id}/log-archive/2026-12-21?cursor=../x:0:0`,`/${id}/log-archive?before=x`,`/${id}/log-archive/2026-12-21?cursor=a:0:0&cursor=b:0:0`]){
  assert.equal((await get(path)).status,400,path);
}
assert.equal(calls.length,before);
failure=new WorkspaceError('WORKSPACE_TIMEOUT',504);
assert.equal((await get(`/${id}/log-archive`)).status,504);
server.close();

// index.js: mevcut log ucuyla aynı ara katmanlar ve aynı yeniden doğrulama kapsamı.
const index=appSource;
const logsGuards=/router\.get\("\/deployments\/:id\/logs", (.*?), async/.exec(index)[1];
assert.ok(index.includes(`guards: [${logsGuards}],`),'aynı ara katmanlar');
const literal=(pattern)=>{const source=pattern.exec(index)[1];return new RegExp(source);};
const allowed=literal(/const ACCOUNT_REAUTH_PATH = \/(.*)\/;/);
const sensitive=literal(/const match = String\(path\)\.match\(\/(.*)\/\);\n\s*return match \? `\/deployments/);
for(const path of [`/deployments/${id}/log-archive`,`/deployments/${id}/log-archive/2026-12-21`]){
  assert.ok(allowed.test(path),path);assert.equal(sensitive.exec(path)[1],id);
  assert.equal(shareRoleAllows('VIEWER','GET',deploymentSubpath(path)),true);
  assert.equal(shareRoleAllows('MANAGER','POST',deploymentSubpath(path)),false);
}
console.log('✓ app-log-archive');
process.exit(0);

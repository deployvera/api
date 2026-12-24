import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import { internalEndpoint, applicationAccessSettings } from './service-network.js';
assert.deepEqual(internalEndpoint('app_uuid_123',3000), {host:'dv-app_uuid_123', port:3000, address:'dv-app_uuid_123:3000',scope:'SERVICE'});
for (const [uuid,port,kind] of [['bad;cmd',3000],['uuid123',0],['uuid123',1.5],['uuid123',65536],['uuid123',3000,'SERVICE']]) assert.equal(internalEndpoint(uuid,port,kind),null);
assert.deepEqual(applicationAccessSettings(['https://app.example'],'PRIVATE'),{domains:'',ports_mappings:'',is_preview_deployments_enabled:false});
assert.deepEqual(applicationAccessSettings(['https://app.example'],'PUBLIC'),{domains:'https://app.example'});
assert.throws(()=>applicationAccessSettings([],'garbage'));
const source=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
const fnSource=source.slice(source.indexOf('export async function setDeploymentExposure'),source.indexOf('/** Alan adı sahipliği için')).replace('export ','');
class DeployError extends Error { constructor(code,message){super(message);this.code=code;} }
async function scenario({notOwned=false,mode='PUBLIC',status='LIVE',activeBuild=false,failPatch=false,failStop=false,previews=false,nativeAuto=false}={}) {
  let row={id:'deployment1',service_id:'service1',coolify_app_uuid:'provider1',exposure:mode,status,domain:'https://app.example'};
  let app={status:status==='LIVE'?'running:healthy':'exited',settings:{is_preview_deployments_enabled:previews,is_auto_deploy_enabled:nativeAuto}};
  const calls=[]; let reads=0;
  const ctx={isEngine:()=>false,DeployError,Date:{now:()=>failStop? (++reads===1?0:50000):0},Promise,setTimeout:(fn)=>fn(),
    findDeployment:async(user,id)=>notOwned?null:{...row}, assertServiceOperable:()=>{},
    acquireServiceMutationLocks:async()=>({serviceIds:['service1'],token:'lock'}), releaseServiceMutationLocks:async()=>calls.push('releaseLock'),
    acquireBuildSlot:async()=>calls.push('acquireSlot'),releaseBuildSlot:async()=>calls.push('releaseSlot'),findSourceMigration:async()=>null,sourceMigrationOpenStates:[],
    setStatus:async(user,id,value)=>{row.status=value;calls.push('status:'+value)},customDomainUrls:()=>[],
    withUser:async(user,cb)=>cb((strings,...values)=>{row.exposure=values[0];calls.push('db:'+values[0])}),
    coolify:{
      setApplicationAutoDeploy:async(uuid,value)=>calls.push(`auto:${value}`),
      applicationMetadata:a=>({domains:a.fqdn?[a.fqdn]:[]}),
      applicationIsRunning:a=>a.status==='running:healthy',getApplication:async()=>({...app}),
      listApplicationDeployments:async()=>activeBuild?[{status:'in_progress'}]:[],
      stopApplication:async()=>{calls.push('stop');if(!failStop)app.status='exited'},
      setApplicationAccess:async(uuid,domains,exposure)=>{calls.push('patch:'+exposure);if(failPatch)throw new Error('provider down');Object.assign(app,applicationAccessSettings(domains,exposure));app.fqdn=app.domains;},
      startApplication:async()=>calls.push('start'),
    }};
  const fn=runInNewContext('('+fnSource+')',ctx);
  try { await fn('owner','deployment1',mode==='PUBLIC'?'PRIVATE':'PUBLIC');return {calls,row}; }
  catch(error){return {calls,row,error};}
}
let result=await scenario();
assert.deepEqual(result.calls,['acquireSlot','stop','status:STOPPED','patch:PRIVATE','db:PRIVATE','start','status:QUEUED','releaseSlot','releaseLock']);
assert.equal(result.row.exposure,'PRIVATE');
result=await scenario({nativeAuto:true});assert.ok(result.calls.indexOf('auto:false') < result.calls.indexOf('stop'));assert.ok(result.calls.indexOf('auto:true') > result.calls.indexOf('start'));
result=await scenario({mode:'PRIVATE'});assert.equal(result.row.exposure,'PUBLIC');assert.ok(result.calls.includes('patch:PUBLIC'));
result=await scenario({status:'STOPPED'});assert.ok(!result.calls.includes('start'));assert.equal(result.row.exposure,'PRIVATE');
for(const options of [{notOwned:true},{activeBuild:true},{previews:true},{status:'BUILDING'}]) {result=await scenario(options);assert.ok(result.error);assert.ok(!result.calls.includes('stop'));assert.ok(!result.calls.includes('patch:PRIVATE'));}
result=await scenario({failPatch:true});assert.equal(result.row.exposure,'PUBLIC');assert.equal(result.row.status,'STOPPED');assert.ok(!result.calls.includes('start'));
result=await scenario({failStop:true});assert.equal(result.error.code,'EXPOSURE_STOP_PENDING');assert.equal(result.row.exposure,'PUBLIC');assert.ok(!result.calls.includes('patch:PRIVATE'));
assert.match(source,/if \(deployment\.exposure === "PRIVATE"\) return \[\]/);
assert.match(source,/PRIVATE_DOMAIN_FORBIDDEN/);
console.log('✓ stable scoped DNS, private provider settings, ownership, active-build guards and safe access transitions');

import assert from'node:assert/strict';import{readFileSync}from'node:fs';import{runInNewContext}from'node:vm';import{environmentScope,validateDatabaseProtocol}from'./environment-scope.js';
const source=readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
const setter=source.match(/export (async function setEnvVar[\s\S]*?)\nexport async function removeEnvVar/)[1];
class DeployError extends Error{constructor(code){super(code);this.code=code}}
for(const [requested,previous,expected]of[[false,false,'RESTART'],[true,false,'REBUILD'],[false,true,'REBUILD'],[undefined,true,'REBUILD']]){
 const result=await fn('owner','deployment','DATABASE_URL','fixture-not-secret',requested);assert.equal(result.applyMode,expected);assert.equal(written[4].is_buildtime,requested??previous);assert.equal(written[4].is_runtime,true);
}
 for(const key of['DEPLOYVERA_BUILD_MEMORY','deployvera_build_cpus'])await assert.rejects(fn('owner','deployment',key,'64g'),{code:'ENV_KEY_RESERVED'});}
for(const active of [false,true]){const calls=[];const fn=runInNewContext(`(${block})`,{DeployError,findDeployment:async()=>({id:'deployment',service_id:'service',coolify_app_uuid:'app'}),assertServiceOperable:()=>{},acquireServiceMutationLocks:async()=>({serviceIds:['service'],token:'lock'}),releaseServiceMutationLocks:async()=>calls.push('unlock'),injectedAdmission:async(user,create)=>{assert.equal(user,'owner');calls.push('admit');return create()},recordEvent:async()=>{},setStatus:async(_u,_id,status)=>({status}),coolify:{listApplicationDeployments:async()=>active?[{status:'in_progress'}]:[],restartApplication:async uuid=>{assert.equal(uuid,'app');calls.push('restart-app-only');return{deployment_uuid:'job'}}}});
 if(active){await assert.rejects(fn('owner','deployment'),{code:'BUILD_IN_PROGRESS'});assert.deepEqual(calls,['unlock']);}else{assert.equal((await fn('owner','deployment')).status,'QUEUED');assert.deepEqual(calls,['admit','restart-app-only','unlock']);}
}
console.log('PASS: actual environment writes preserve scopes, runtime apply restarts only the app, manual admission and active-job guards remain');
const deploySource=source.match(/export (async function deploy\(userId,[\s\S]*?)\n\/\*\* Apply runtime/)[1];
for(const kind of ['APPLICATION','SERVICE']){const calls=[];const deploy=runInNewContext(`(${deploySource})`,{findDeployment:async()=>({coolify_resource_kind:kind,coolify_app_uuid:'resource'}),assertServiceOperable:()=>{},assertDeploymentSourceAccess:async()=>calls.push('source-check'),captureRuntimeSnapshot:async()=>{},recordEvent:async()=>{},setStatus:async()=>{},coolify:{startResource:async type=>{assert.equal(type,'SERVICE');calls.push('service-start')},triggerDeploy:async()=>calls.push('app-build')}});await deploy('owner','deployment');assert.deepEqual(calls,kind==='SERVICE'?['service-start']:['source-check','app-build']);}
console.log('PASS: native service redeploy never calls application cache settings; app source guards retained');

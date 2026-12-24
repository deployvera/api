import { appSource } from "./app-source.test-helper.mjs";
import assert from'node:assert/strict';import{readFileSync}from'node:fs';import{runInNewContext}from'node:vm';
const source=readFileSync(new URL('./coolify.js',import.meta.url),'utf8').match(/export (async function triggerDeploy[\s\S]*?)\nexport const listApplicationDeployments/)[1];
for(const incoming of ['dev','Main','refs/heads/main','refs/tags/main',undefined,'']){
 let writes=0;const trigger=runInNewContext(`(${source})`,{getApplication:async()=>({git_branch:'main'}),request:async()=>{writes++},console:{warn(){}}});
 const result=await trigger('app',{source:'PUSH',branch:incoming});assert.equal(writes,0);assert.equal(result.ignored,true);
}
for(const branch of ['main','feature/login']){
 let writes=0;const trigger=runInNewContext(`(${source})`,{composeGate:async()=>{},repositoryRiskGate:async()=>{},buildPreflightGate:async()=>null,getApplication:async()=>({git_branch:branch}),request:async(path,options)=>{if(path==="/deploy"){writes++;assert.equal(options.query.force,false);}else assert.equal(options.body.disable_build_cache,false);return{deployments:[]}},console:{warn(){}}});
 await trigger('app',{source:'PUSH',branch});assert.equal(writes,1);
}
const deployments=readFileSync(new URL('./deployments.js',import.meta.url),'utf8');const index=appSource;
for(const line of (deployments+'\n'+index).split('\n').filter(l=>/triggerDeploy|triggerCoolifyDeploy/.test(l)&&/source: "PUSH"/.test(l)))assert.match(line,/branch/,'Every webhook/recovery path must pass the exact branch');
console.log('PASS: push branch exact/case-sensitive matching, slash branches, missing branches and tags fail closed before any deployment request');

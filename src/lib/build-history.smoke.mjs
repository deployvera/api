import assert from 'node:assert/strict';
import fs from 'node:fs';import {runInNewContext} from 'node:vm';
const source=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8').match(/export (async function listBuilds[\s\S]*?\n})\n/)[1];
let requested;
const list=runInNewContext(`(${source})`,{findDeployment:async()=>({coolify_app_uuid:'fixture'}),coolify:{listApplicationDeployments:async(id,page)=>{requested=page;return {deployments:[]}}},buildTriggerSources:async()=>new Map(),toBuild:x=>x,withUser:async()=>[],PUSH_RATE_LIMITED_ACTION:'PUSH_RATE_LIMITED'});
await list('owner','project',{skip:'30',take:'10'});assert.equal(requested.skip,30);assert.equal(requested.take,10);
await list('owner','project',{skip:-4,take:1000});assert.equal(requested.skip,0);assert.equal(requested.take,100);
console.log('✓ provider build pagination is bounded and offsets are preserved');

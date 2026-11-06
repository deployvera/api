import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {commitRelation} from './commit-relation.js';
const text=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
const source=text.match(/export (async function deploymentCommitStatus[\s\S]*?\n})/)[1];
class DeployError extends Error {constructor(code){super(code);this.code=code;}}
 findDeployment:async(user)=>user===owner?{branch:'main',last_deployed_at:'fixture'}:null,
 redisClient:{get:async()=>null,set:async()=>{}},
 listBuilds:async(user,id,page)=>{assert.equal(page.take,100);if(buildsFail)throw new Error('builds unavailable');return [{status:'cancelled',commit:'abcdef1234567890'},{status:'finished',commit:'123456789abcdef0'}];},
});
assert.equal((await status(owner,'app')).state,'behind');
sourceFails=true;const partial=await status(owner,'app');assert.equal(partial.deployed,'123456789abcdef0');assert.equal(partial.state,'unknown');assert.equal(partial.latest,null);assert.equal(partial.sourceError,'GIT_CONNECTION_UNAVAILABLE');
await assert.rejects(status('other','app'),{code:'DEPLOYMENT_NOT_FOUND'});
buildsFail=true;await assert.rejects(status(owner,'app'),/provider unavailable/);
console.log('✓ owner-scoped partial commit evidence retains the admin unlock boundary');

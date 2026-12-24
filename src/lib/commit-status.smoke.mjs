import { appSource } from "./app-source.test-helper.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {commitRelation} from './commit-relation.js';
import {commitSourceError} from './commit-status-error.js';
const text=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
const source=text.match(/export (async function deploymentCommitStatus[\s\S]*?\n})/)[1];
let owner='owner',sourceFails=false,sourceCode=null,buildsFail=false,retryAfter;
class DeployError extends Error {constructor(code){super(code);this.code=code;}}
const status=runInNewContext(`(${source})`,{DeployError,commitRelation,commitSourceError,crypto,cachedCommitStatus:(_key,load)=>load(),
 findDeployment:async(user)=>user===owner?{branch:'main',last_deployed_at:'fixture'}:null,
 redisClient:{get:async()=>null,set:async()=>{}},
 listRepositoryCommits:async()=>{if(sourceFails)throw Object.assign(new Error('provider unavailable'),{code:sourceCode,retryAfterSeconds:retryAfter});return [{sha:'abcdef1234567890'},{sha:'123456789abcdef0'}];},
 listBuilds:async(user,id,page)=>{assert.equal(page.take,100);if(buildsFail)throw new Error('builds unavailable');return [{status:'cancelled',commit:'abcdef1234567890'},{status:'finished',commit:'123456789abcdef0'}];},
});
assert.equal((await status(owner,'app')).state,'behind');
sourceFails=true;const partial=await status(owner,'app');assert.equal(partial.deployed,'123456789abcdef0');assert.equal(partial.state,'unknown');assert.equal(partial.latest,null);assert.equal(partial.sourceError,'GIT_CONNECTION_UNAVAILABLE');
const expectations={GITHUB_RECONNECT_REQUIRED:'GIT_RECONNECT_REQUIRED',GITHUB_NOT_CONNECTED:'GIT_RECONNECT_REQUIRED',GITLAB_RECONNECT_REQUIRED:'GIT_RECONNECT_REQUIRED',GITEA_NOT_CONNECTED:'GIT_RECONNECT_REQUIRED',GITEA_RECONNECT_REQUIRED:'GIT_RECONNECT_REQUIRED',GITHUB_REPO_FORBIDDEN:'GIT_ACCESS_FORBIDDEN',GITLAB_REPO_FORBIDDEN:'GIT_ACCESS_FORBIDDEN',GITEA_REPO_FORBIDDEN:'GIT_ACCESS_FORBIDDEN',GITHUB_RATE_LIMITED:'GIT_RATE_LIMITED',COMMIT_DEPLOY_UNSUPPORTED:null,GITHUB_UNAVAILABLE:'GIT_CONNECTION_UNAVAILABLE',GITLAB_UNAVAILABLE:'GIT_CONNECTION_UNAVAILABLE',SOMETHING_ELSE:'GIT_CONNECTION_UNAVAILABLE'};
for(const[code,expected]of Object.entries(expectations)){sourceCode=code;const result=await status(owner,'app');assert.equal(result.sourceError,expected,code);assert.equal(result.state,'unknown');assert.equal(result.deployed,'123456789abcdef0');}
sourceCode='GITHUB_RATE_LIMITED';retryAfter=725;
{const limited=await status(owner,'app');assert.equal(limited.sourceError,'GIT_RATE_LIMITED');assert.equal(limited.retryAfterSeconds,725);}
retryAfter=undefined;{const quiet=await status(owner,'app');assert.equal(quiet.retryAfterSeconds,undefined);}
sourceCode=null;
await assert.rejects(status('other','app'),{code:'DEPLOYMENT_NOT_FOUND'});
buildsFail=true;await assert.rejects(status(owner,'app'),/provider unavailable/);
assert.match(appSource,/router.get\("\/deployments\/:id\/commit-status", requireAuth, requirePrivilegedAccountUnlock,/);
console.log('✓ owner-scoped partial commit evidence retains the admin unlock boundary');

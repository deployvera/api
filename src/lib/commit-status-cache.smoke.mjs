import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createCommitStatusCache } from './commit-status-cache.js';
import { commitRelation } from './commit-relation.js';
import { commitSourceError } from './commit-status-error.js';
let now = 0, calls = 0;
const cache = createCommitStatusCache({ now: () => now, max: 2 });
const load = async () => { calls++; await Promise.resolve(); return { state: 'current' }; };
await Promise.all(Array.from({length: 30}, () => cache('owner:app:revision', load)));
assert.equal(calls, 1);
await cache('owner:app:revision', load); assert.equal(calls, 1);
await cache('other:app:revision', load); assert.equal(calls, 2);
now = 180_001; await cache('owner:app:revision', load); assert.equal(calls, 3);
await assert.rejects(cache('failure', async () => { throw Error('offline'); }));
await cache('failure', load); assert.equal(calls, 4);
await cache('failure', load, 180_000, true); assert.equal(calls, 5);
const fn = fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8').match(/export (async function deploymentCommitStatus[\s\S]*?\n})/)[1];
let builds = 0, git = 0, owned = true, reads = 0;
const row = {branch:'main',repo_url:'https://git.test/owner/app',last_deployed_at:'today',latest_build:{id:'build1',status:'finished',commit:'a'.repeat(40)}};
const status = runInNewContext(`(${fn})`, {
 crypto, commitRelation, commitSourceError, cachedCommitStatus:createCommitStatusCache(),
 DeployError:class extends Error {constructor(code){super(code);this.code=code;}},
 findDeployment:async()=>{reads++;return owned?row:null;},
 redisClient:{get:async()=>'{corrupt',set:async()=>{}},
 listRepositoryCommits:async()=>{git++;return [{sha:'a'.repeat(40)}];},
 listBuilds:async()=>{builds++;return [{status:'finished',commit:'a'.repeat(40)}];},
});
const results = await Promise.all(Array.from({length:20},()=>status('owner','app')));
assert.ok(results.every(x=>x.state==='current'));
assert.equal(git,1);assert.equal(builds,0);assert.equal(reads,20);
owned=false;await assert.rejects(status('owner','app'),{code:'DEPLOYMENT_NOT_FOUND'});
owned=true;row.latest_build={id:'build2',status:'cancelled',commit:'b'.repeat(40)};
await status('owner','app');assert.equal(git,2);assert.equal(builds,1);
row.branch='other';await status('owner','app');assert.equal(git,3);
await status('owner','app',{refresh:true});assert.equal(git,4);
let errorNow=0,errorCalls=0;const errors=createCommitStatusCache({now:()=>errorNow});
const partial=async()=>{errorCalls++;return {sourceError:'GIT_CONNECTION_UNAVAILABLE'};};
await errors('partial',partial);errorNow=9999;await errors('partial',partial);assert.equal(errorCalls,1);
errorNow=10001;await errors('partial',partial);assert.equal(errorCalls,2);
for(const code of ['GIT_RECONNECT_REQUIRED','GIT_ACCESS_FORBIDDEN','GIT_RATE_LIMITED','GIT_CONNECTION_UNAVAILABLE']){let n=0,t=0;const c=createCommitStatusCache({now:()=>t});const load=async()=>{n++;return {sourceError:code};};await c(code,load);t=9999;await c(code,load);assert.equal(n,1,code);t=10001;await c(code,load);assert.equal(n,2,code);}
let okCalls=0,okNow=0;const okCache=createCommitStatusCache({now:()=>okNow});const okLoad=async()=>{okCalls++;return {sourceError:null,state:'unknown'};};
await okCache('unsupported',okLoad);okNow=100_000;await okCache('unsupported',okLoad);assert.equal(okCalls,1,'a null sourceError (comparison unavailable by design) keeps the normal TTL');
console.log('✓ 20 concurrent status reads share one Git request and zero Coolify history reads; ownership, revision and fallback remain enforced');

// Hız sınırı hatası bekleme süresi kadar (en çok normal TTL) saklanır; sınırsız hatalar 10 sn.
{let t=0,n=0;const c=createCommitStatusCache({now:()=>t});
 const limited=async()=>{n++;return {sourceError:'GIT_RATE_LIMITED',retryAfterSeconds:120};};
 await c('rl',limited);t=119_000;await c('rl',limited);assert.equal(n,1);t=120_001;await c('rl',limited);assert.equal(n,2);}
console.log('✓ rate-limited status is cached for the retry window');

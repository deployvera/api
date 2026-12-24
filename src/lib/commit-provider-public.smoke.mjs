import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
const text=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
const pick=(re)=>text.match(re)[1];
const helper=pick(/(const isGitHubUrl = [\s\S]*?\n};)/);
const provider=pick(/(function commitProvider[\s\S]*?\n})/);
const list=pick(/export (async function listRepositoryCommits[\s\S]*?\n})/);
class DeployError extends Error{constructor(code,message){super(message??code);this.code=code;}}
class GitHubError extends Error{constructor(code){super(code);this.code=code;}}
const calls=[];
let row,accessChecks=0;
const github={GitHubError,
 listPublicRepositoryCommits:async(...args)=>{calls.push(['public',...args]);return [{sha:'a'.repeat(40)}];},
 listRepositoryCommits:async(...args)=>{calls.push(['connected',...args]);return [{sha:'b'.repeat(40)}];}};
const none=class extends Error{};
const ctx={URL,DeployError,github,gitlab:{GitLabError:none},gitea:{GiteaError:none},giteaOAuth:{GiteaOAuthError:none},
 internalGiteaCloneUrl:()=>false,findDeployment:async()=>row,
 assertDeploymentSourceAccess:async()=>{accessChecks++;return null;}};
const code=`${helper}\n${provider}\n(${list})`;
const listCommits=runInNewContext(code,ctx);
const base={coolify_resource_kind:'APPLICATION',branch:'main',repo_url:'https://github.com/acme/open',source_provider:'PUBLIC'};

row={...base};
await assert.rejects(listCommits('u','d'),{code:'COMMIT_DEPLOY_UNSUPPORTED'});
assert.equal(calls.length,0,'commit picker/deploy paths stay unsupported for PUBLIC sources');
assert.equal((await listCommits('u','d',null,{allowPublic:true}))[0].sha,'a'.repeat(40));
assert.deepEqual(calls.at(-1),['public','u','https://github.com/acme/open','main',50]);
assert.equal(accessChecks,2,'source access check still runs first');
await listCommits('u','d','c'.repeat(40),{allowPublic:true});
assert.equal(calls.at(-1)[3],'c'.repeat(40));

row={...base,repo_url:'https://gitlab.com/acme/open'};
await assert.rejects(listCommits('u','d',null,{allowPublic:true}),{code:'COMMIT_DEPLOY_UNSUPPORTED'});
row={...base,repo_url:'not a url'};
await assert.rejects(listCommits('u','d',null,{allowPublic:true}),{code:'COMMIT_DEPLOY_UNSUPPORTED'});
row={...base,repo_url:'https://evilgithub.com/acme/open'};
await assert.rejects(listCommits('u','d',null,{allowPublic:true}),{code:'COMMIT_DEPLOY_UNSUPPORTED'});

row={...base,source_provider:'GITHUB'};
assert.equal((await listCommits('u','d',null,{allowPublic:true}))[0].sha,'b'.repeat(40));
assert.equal(calls.at(-1)[0],'connected','connected GitHub keeps its authorised path');
row={...base,coolify_resource_kind:'DATABASE'};
await assert.rejects(listCommits('u','d',null,{allowPublic:true}),{code:'COMMIT_DEPLOY_UNSUPPORTED'});
console.log('✓ PUBLIC GitHub sources are comparable read-only; every other path keeps its previous behaviour');

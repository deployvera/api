import { appSource } from "./app-source.test-helper.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
const text=appSource;
const fn=text.match(/(function githubErrorResponse[\s\S]*?\n})/)[1];
class GitHubError extends Error{constructor(code){super(code);this.code=code;}}
const extras=text.match(/(function rateLimitExtras[\s\S]*?\n})/)[1];
const respond=runInNewContext(`(()=>{${extras};return ${fn}})()`,{github:{GitHubError},console,Number});
const call=(code)=>{const out={};const res={status(s){out.status=s;return this;},json(b){out.body=b;return this;}};respond(res,new GitHubError(code));return out;};
assert.equal(JSON.stringify(call('GITHUB_RATE_LIMITED')),JSON.stringify({status:429,body:{status:'GitHub operation failed',code:'GITHUB_RATE_LIMITED'}}));
// Bekleme süresi gövdeye ve Retry-After başlığına geçer; yokken gövde değişmez.
{const out={};const headers={};const res={set(k,v){headers[k]=v;return this;},status(s){out.status=s;return this;},json(b){out.body=b;return this;}};
 respond(res,Object.assign(new GitHubError('GITHUB_RATE_LIMITED'),{retryAfterSeconds:720,reason:'own_budget'}));
 assert.equal(out.status,429);assert.equal(JSON.stringify(out.body),JSON.stringify({status:'GitHub operation failed',code:'GITHUB_RATE_LIMITED',retryAfterSeconds:720,reason:'own_budget'}));assert.equal(headers['Retry-After'],'720');
 const other={};respond({status(){return this;},json(b){other.body=b;return this;}},Object.assign(new GitHubError('GITHUB_UNAVAILABLE'),{retryAfterSeconds:5}));assert.equal(other.body.retryAfterSeconds,undefined);}
// Existing statuses must not change.
assert.equal(call('GITHUB_NOT_CONFIGURED').status,503);
assert.equal(call('GITHUB_UNAVAILABLE').status,502);
assert.equal(call('GITHUB_REPO_FORBIDDEN').status,403);
assert.equal(call('GITHUB_RECONNECT_REQUIRED').status,400);
assert.equal(call('GITHUB_OAUTH_FAILED').status,400);
// Deploy routes: rate limit is 429, reconnect stays 403.
assert.match(text,/error\.code === "GITHUB_RATE_LIMITED"\) status = 429;/);
assert.match(text,/status\(status\)\.json\(\{ status: error\.message, code: error\.code, \.\.\.\(Array\.isArray\(error\.issues\) \? \{ issues: error\.issues \} : \{\}\), \.\.\.rateLimitExtras\(res, error\) \}\)/);
console.log('✓ GITHUB_RATE_LIMITED maps to 429; existing GitHub error statuses unchanged');

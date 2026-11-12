import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
const fn=text.match(/(function githubErrorResponse[\s\S]*?\n})/)[1];
class GitHubError extends Error{constructor(code){super(code);this.code=code;}}
const call=(code)=>{const out={};const res={status(s){out.status=s;return this;},json(b){out.body=b;return this;}};respond(res,new GitHubError(code));return out;};
assert.equal(JSON.stringify(call('GITHUB_RATE_LIMITED')),JSON.stringify({status:429,body:{status:'GitHub operation failed',code:'GITHUB_RATE_LIMITED'}}));
// Existing statuses must not change.
assert.equal(call('GITHUB_NOT_CONFIGURED').status,503);
assert.equal(call('GITHUB_UNAVAILABLE').status,502);
assert.equal(call('GITHUB_REPO_FORBIDDEN').status,403);
assert.equal(call('GITHUB_RECONNECT_REQUIRED').status,400);
assert.equal(call('GITHUB_OAUTH_FAILED').status,400);
// Deploy routes: rate limit is 429, reconnect stays 403.
assert.match(text,/error\.code === "GITHUB_RATE_LIMITED"\) status = 429;/);
console.log('✓ GITHUB_RATE_LIMITED maps to 429; existing GitHub error statuses unchanged');

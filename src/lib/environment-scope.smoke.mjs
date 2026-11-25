import assert from'node:assert/strict';import{environmentScope}from'./environment-scope.js';
for(const key of ['DATABASE_URL','REDIS_URL','API_URL','JWT_SECRET']){const s=environmentScope(key);assert.equal(s.options.is_buildtime,false);assert.equal(s.applyMode,'RESTART')}
for(const key of ['NEXT_PUBLIC_API_URL','VITE_API_URL','NODE_ENV','NIXPACKS_NODE_VERSION']){const s=environmentScope(key);assert.equal(s.options.is_buildtime,true);assert.equal(s.applyMode,'REBUILD')}
assert.equal(environmentScope('CUSTOM_BUILD_SECRET',undefined,{is_buildtime:true}).options.is_buildtime,true,'older clients retain existing explicit build scopes');
assert.equal(environmentScope('DATABASE_URL',false,{is_buildtime:true}).applyMode,'REBUILD','demotion needs one clean build before future runtime-only updates');
assert.equal(environmentScope('DATABASE_URL',false,{is_buildtime:false}).applyMode,'RESTART');
assert.equal(environmentScope('DATABASE_URL',true).applyMode,'REBUILD');
assert.throws(()=>environmentScope('DATABASE_URL','false'),{code:'ENV_SCOPE_INVALID'});
console.log('PASS: runtime-only defaults, compiled/builder variables inferred, legacy scopes preserved, one rebuild on demotion, explicit scope validation');

assert.equal(environmentScope('PUBLIC_URL',undefined,undefined,'dockerfile').options.is_buildtime,false,'generic PUBLIC_ stays runtime for Dockerfile apps');
assert.equal(environmentScope('PUBLIC_URL',undefined,undefined,'nixpacks').options.is_buildtime,true);
assert.equal(environmentScope('PUBLIC_URL',true,undefined,'dockerfile').options.is_buildtime,true,'explicit build flag kept');
for(const key of ['NUXT_PUBLIC_X','EXPO_PUBLIC_X','VITE_X'])assert.equal(environmentScope(key,undefined,undefined,'dockerfile').options.is_buildtime,true);

import assert from 'node:assert/strict';import{makePreviewAuth,previewCredentials}from './preview-auth.js';
for(const input of [{},{enabled:'true'},{enabled:true,username:'preview',password:'short'},{enabled:true,username:'bad:header',password:'long-enough-password'},{enabled:true,username:'preview',password:'é'.repeat(37)},{enabled:true,username:'preview',password:'a'.repeat(73)}])assert.throws(()=>previewCredentials(input),{code:'PREVIEW_AUTH_INVALID'});
assert.deepEqual(previewCredentials({enabled:false,password:'ignored'}),{is_http_basic_auth_enabled:false});
const actions=[];let app={build_pack:'dockerfile',fqdn:'https://example.apps.test',is_http_basic_auth_enabled:true,http_basic_auth_password:'never expose me',http_basic_auth_username:'client'};
const deployment={coolify_app_uuid:'owned-app',domain:'https://example.apps.test',status:'LIVE',exposure:'PUBLIC',service_status:'ACTIVE'};
const service=makePreviewAuth({baseDomain:'apps.test',findDeployment:async uid=>uid==='owner'?deployment:null,getApplication:async()=>app,setAuth:async(id,body)=>actions.push({id,body}),restartApplication:async id=>actions.push({restart:id}),probe:async url=>{assert.equal(url,'https://example.apps.test');return true}});
await assert.rejects(service.set('other','project',{enabled:false}),{code:'DEPLOYMENT_NOT_FOUND'});assert.equal(actions.length,0);
const state=await service.get('owner','project');assert.equal(state.liveProtected,true);assert.equal(JSON.stringify(state).includes('never expose me'),false);
await service.set('owner','project',{enabled:true,username:'client',password:'Fixture-password-123'});assert.equal(actions[0].id,'owned-app');assert.equal(actions[1].restart,'owned-app');
app={...app,build_pack:'dockercompose'};await assert.rejects(service.set('owner','project',{enabled:false}),{code:'PREVIEW_AUTH_COMPOSE'});
app={...app,build_pack:'dockerfile',fqdn:'http://unsafe.apps.test'};await assert.rejects(service.set('owner','project',{enabled:true}),{code:'PREVIEW_AUTH_HTTPS'});
console.log('PASS: owner-scoped preview auth, HTTPS and supported proxy mode, byte-safe credentials, no password disclosure, native provider apply');

assert.equal(previewCredentials({enabled:true,username:"client",password:"a".repeat(32)}).http_basic_auth_password.length,32);

assert.equal(previewCredentials({enabled:true,username:"client",password:"a".repeat(72)}).http_basic_auth_password.length,72);

import assert from 'node:assert/strict';
process.env.COOLIFY_URL='http://provider.invalid';
process.env.COOLIFY_TOKEN='test-only';
process.env.COOLIFY_SERVER_UUID='fixture';
const {getApplication,setApplicationAutoDeploy}=await import('./coolify.js');
const originalFetch=globalThis.fetch;
const reply=enabled=>new Response(JSON.stringify({settings:{is_auto_deploy_enabled:enabled}}),{status:200});
try {
 for(const status of [0,502,503,504]) {
  let reads=0;
  globalThis.fetch=async()=>{if(++reads===1){if(!status)throw new Error('lost connection');return new Response('',{status});}return reply(false)};
  assert.equal((await getApplication('fixture')).settings.is_auto_deploy_enabled,false);assert.equal(reads,2);
 }
 let calls=[];
 globalThis.fetch=async(_url,options)=>{calls.push(options.method);return reply(false)};
 await setApplicationAutoDeploy('fixture',false);assert.deepEqual(calls,['GET'],'no redundant native PATCH');
 // Provider committed the PATCH but the response was lost.
 let enabled=true;
 calls=[];globalThis.fetch=async(_url,options)=>{calls.push(options.method);if(options.method==='PATCH'){enabled=false;throw new Error('timeout after commit')}return reply(enabled)};
 await setApplicationAutoDeploy('fixture',false);assert.deepEqual(calls,['GET','PATCH','GET']);
 // A gateway error can have the same ambiguous outcome.
 enabled=false;calls=[];globalThis.fetch=async(_url,options)=>{calls.push(options.method);if(options.method==='PATCH'){enabled=true;return new Response('',{status:504})}return reply(enabled)};
 await setApplicationAutoDeploy('fixture',true);assert.deepEqual(calls,['GET','PATCH','GET']);
 // An unchanged provider value must never be reported as success or replayed.
 calls=[];globalThis.fetch=async(_url,options)=>{calls.push(options.method);if(options.method==='PATCH')throw new Error('timeout before commit');return reply(true)};
 await assert.rejects(setApplicationAutoDeploy('fixture',false),{name:'CoolifyError',status:0});assert.equal(calls.filter(x=>x==='PATCH').length,1);assert.equal(calls.filter(x=>x==='GET').length,3);
 // Permission/validation failures are final, never hidden by matching reads.
 for(const status of [403,422]) {
  calls=[];globalThis.fetch=async(_url,options)=>{calls.push(options.method);return options.method==='GET'?reply(true):new Response('',{status})};
  await assert.rejects(setApplicationAutoDeploy('fixture',false),{status});assert.deepEqual(calls,['GET','PATCH']);
 }
 // Broken body streams are normalized and reads recover, too.
 let reads=0;globalThis.fetch=async()=>++reads===1?{ok:true,text:async()=>{throw new Error('socket closed during body')}}:reply(false);
 await getApplication('fixture');assert.equal(reads,2);
 reads=0;globalThis.fetch=async()=>{reads++;throw new Error('offline')};
 await assert.rejects(getApplication('fixture'),{name:'CoolifyError',status:0});assert.equal(reads,3,"bounded retry budget");
 console.log('PASS provider read recovery, no-op settings, lost write response verification, unchanged/denied failures and no mutation replay');
}finally{globalThis.fetch=originalFetch}

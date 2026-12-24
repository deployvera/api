import assert from 'node:assert/strict';
import {snapshotLinkedResourceMoves,moveLinkedResources,linkedResourceMovesVerified}from './linked-resource-move.js';
const resources=[{coolify_resource_kind:'DATABASE',coolify_resource_uuid:'postgres-fixture'},{coolify_resource_kind:'DATABASE',coolify_resource_uuid:'redis-fixture'}];
for(const mode of ['ok','lost-response','failed-second']){
 const env=new Map(resources.map(r=>[r.coolify_resource_uuid,'source']));const writes=[];
 const provider={getResource:async(kind,uuid)=>({uuid,environment:{uuid:env.get(uuid)}}),moveResource:async(kind,uuid,target)=>{assert.equal(kind,'DATABASE');writes.push(uuid);if(mode==='failed-second'&&uuid==='redis-fixture'&&target==='target')throw new Error('provider unavailable');env.set(uuid,target);if(mode==='lost-response')throw new Error('response lost')}};
 const plan=await snapshotLinkedResourceMoves(provider,resources,'target');
 assert.equal(await linkedResourceMovesVerified(provider,plan),false);
 if(mode==='failed-second'){
  await assert.rejects(moveLinkedResources(provider,plan),/provider unavailable/);
  assert.equal(await linkedResourceMovesVerified(provider,plan),false,'partial move never completes');
 }else{
  await moveLinkedResources(provider,plan);assert.equal(await linkedResourceMovesVerified(provider,plan),true);
  const before=writes.length;await moveLinkedResources(provider,plan);assert.equal(writes.length,before,'idempotent retry does not move again');
 }
 await moveLinkedResources(provider,plan,true);assert.equal(await linkedResourceMovesVerified(provider,plan,true),true);
 assert.ok(writes.length<=4,'no automatic mutation replay');
}
await assert.rejects(snapshotLinkedResourceMoves({},[{coolify_resource_kind:'DATABASE',coolify_resource_uuid:'../victim'}],'target'),/Invalid/);
await assert.rejects(snapshotLinkedResourceMoves({getResource:async()=>({uuid:'different',environment:{uuid:'source'}})},resources,'target'),/unavailable/);
console.log('PASS linked PG/Redis moves: explicit bindings, readback, partial failure, lost responses, idempotent rollback and unrelated resources excluded');

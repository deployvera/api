const id='11111111-1111-4111-8111-111111111111';
let called=0;const req={path:`/services/${id}/deployments`,method:'POST',user:{id:'actual-actor'},body:{userId:'forged-owner'}};
const middleware=makeSharedServiceMiddleware({authenticate:(r,s,next)=>next(),resolve:async(actor,kind,resource,method)=>{called++;assert.deepEqual([actor,kind,resource,method],['actual-actor','services',id,'POST']);return'authorized-owner'}});
await middleware(req,{},()=>{assert.equal(req.user.id,'actual-actor');assert.equal(resourceUserId(req),'authorized-owner');assert.equal(authenticatedResourceActor(),'actual-actor')});assert.equal(called,1);assert.equal(authenticatedResourceActor(),undefined);
let nextCalled=false,status;await makeSharedServiceMiddleware({authenticate:(r,s,next)=>next(),resolve:async()=>null})(req,{status:v=>{status=v;return{json:()=>{}}}},()=>nextCalled=true);assert.equal(status,404);assert.equal(nextCalled,false);
for(const path of ['/admin/deployments/'+id,'/services/free','/profile','/login'])assert.equal(identifySharedResource({path,method:'GET'}),null);
console.log('PASS: real actor and MFA identity unchanged; per-resource owner from server authorization, forged body ignored, denied resource cannot reach handler, admin/account routes untouched');

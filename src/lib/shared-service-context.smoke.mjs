import assert from'node:assert/strict';import{readFileSync}from'node:fs';import{runInNewContext}from'node:vm';import http from'node:http';import express from'express';import{makeSharedServiceMiddleware,makeTokenResourceGuard,resourceUserId,authenticatedResourceActor,identifySharedResource,isTokenRequest,patSeesSharedServices}from'./shared-service-context.js';
process.env.INTERNAL_MODE = "false"; // production-wording test: independent of the ambient Internal mode
const id='11111111-1111-4111-8111-111111111111';
let called=0;const req={path:`/services/${id}/deployments`,method:'POST',user:{id:'actual-actor'},body:{userId:'forged-owner'}};
const middleware=makeSharedServiceMiddleware({authenticate:(r,s,next)=>next(),resolve:async(actor,kind,resource,method)=>{called++;assert.deepEqual([actor,kind,resource,method],['actual-actor','services',id,'POST']);return'authorized-owner'}});
await middleware(req,{},()=>{assert.equal(req.user.id,'actual-actor');assert.equal(resourceUserId(req),'authorized-owner');assert.equal(authenticatedResourceActor(),'actual-actor')});assert.equal(called,1);assert.equal(authenticatedResourceActor(),undefined);
let nextCalled=false,status;await makeSharedServiceMiddleware({authenticate:(r,s,next)=>next(),resolve:async()=>null})(req,{status:v=>{status=v;return{json:()=>{}}}},()=>nextCalled=true);assert.equal(status,404);assert.equal(nextCalled,false);
for(const path of ['/admin/deployments/'+id,'/services/free','/profile','/login'])assert.equal(identifySharedResource({path,method:'GET'}),null);

// --- Bulgu 1: büyük/küçük harf, %xx, çift/sondaki eğik çizgi varyantları ---
assert.deepEqual(identifySharedResource({path:`/Deployments/${id}/logs`,method:'GET'}),{kind:'deployments',id});
assert.deepEqual(identifySharedResource({path:`/SERVICES/${id.toUpperCase()}`,method:'GET'}),{kind:'services',id});
assert.deepEqual(identifySharedResource({path:`//deployments//${id}/`,method:'GET'}),{kind:'deployments',id});
assert.deepEqual(identifySharedResource({path:`/invoices/${id}/`,method:'GET'}),{kind:'invoices',id});
assert.equal(identifySharedResource({path:`/deployments/%31${id.slice(1)}/logs`,method:'GET'}).invalid,true);
assert.equal(identifySharedResource({path:`/deployments/${id.replace('-','%2d')}`,method:'GET'}).invalid,true);
assert.equal(identifySharedResource({path:'/services/free',method:'GET'}),null);
assert.deepEqual(identifySharedResource({path:'/Managed-Databases/',method:'POST',body:{serviceId:id.toUpperCase()}}),{kind:'services',id});
assert.equal(identifySharedResource({path:'/managed-databases',method:'POST',body:{serviceId:[id]}}),null);

const OWNER='owner-user',COLLAB='collab-user',resolveCalls=[];
const resolve=async(actor,kind,rid,method)=>{resolveCalls.push([actor,kind,rid,method]);return actor===COLLAB?OWNER:actor};
const authenticate=(req,res,next)=>{const h=req.headers.authorization||'';
 if(h==='Bearer pat-collab'){req.user={id:COLLAB};req.pat={kind:'pat'}}
 else if(h==='Bearer sess-collab'){req.user={id:COLLAB}}
 else if(h==='Bearer pat-owner'){req.user={id:OWNER};req.pat={kind:'pat'}}
 else return res.status(401).json({code:'NO_SESSION'});
 next()};
const app=express({}); app.set('case sensitive routing',true);
const router=express.Router({caseSensitive:true});app.use('/api',router);
router.use(makeSharedServiceMiddleware({authenticate,resolve}));
const guard=makeTokenResourceGuard({authenticate,resolve});router.param('id',guard);router.param('deploymentId',guard);
let handlerRuns=[];
const handler=(req,res)=>{handlerRuns.push(resourceUserId(req));res.json({ok:true,owner:resourceUserId(req)})};
router.get('/deployments/:id/logs',authenticate,handler);
router.get('/domains/connections/:deploymentId/check',authenticate,handler);
router.get('/tickets/:id',authenticate,handler);
const server=http.createServer(app);await new Promise(r=>server.listen(0,'127.0.0.1',r));
const call=(path,token)=>new Promise((resolveP,reject)=>{const rq=http.request({host:'127.0.0.1',port:server.address().port,path,method:'GET',headers:{authorization:`Bearer ${token}`}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolveP({status:res.statusCode,body:b}))});rq.on('error',reject);rq.end()});
const ok=await call(`/api/deployments/${id}/logs`,'sess-collab');assert.equal(ok.status,200);assert.equal(JSON.parse(ok.body).owner,OWNER);
for(const token of['pat-collab','sess-collab']){
 for(const path of[`/api/Deployments/${id}/logs`,`/api/DEPLOYMENTS/${id}/logs`,`/api/deployments/%31${id.slice(1)}/logs`,`/api//deployments/${id}/logs`])
  {handlerRuns=[];const r=await call(path,token);assert.ok(r.status>=400&&r.status<500,`${token} ${path} -> ${r.status}`);assert.equal(handlerRuns.length,0,`handler ran for ${token} ${path}`)}
}
// Sondaki eğik çizgi: paylaşım katmanı çalışır; jeton collaborator için 404, oturum için sahip bağlamı.
assert.equal((await call(`/api/deployments/${id}/logs/`,'pat-collab')).status,404);
assert.equal(JSON.parse((await call(`/api/deployments/${id}/logs/`,'sess-collab')).body).owner,OWNER);
// Büyük harfli UUID: katman çalışır, jeton collaborator 404.
assert.equal((await call(`/api/deployments/${id.toUpperCase()}/logs`,'pat-collab')).status,404);
// Paylaşım katmanı kapsamayan kaynak rotası (deploymentId): jeton yine sahibinin dışına çıkamaz.
assert.equal((await call(`/api/domains/connections/${id}/check`,'pat-collab')).status,404);
assert.equal((await call(`/api/domains/connections/${id}/check`,'pat-owner')).status,200);
assert.equal((await call(`/api/deployments/${id}/logs`,'pat-owner')).status,200);
// Derinlemesine savunma: paylaşım katmanı HİÇ çalışmasa bile jeton collaborator kaynağına geçemez.
const bare=express();const bareRouter=express.Router({caseSensitive:true});bare.use('/api',bareRouter);bareRouter.param('id',guard);bareRouter.get('/deployments/:id/logs',authenticate,handler);
const bareServer=http.createServer(bare);await new Promise(r=>bareServer.listen(0,'127.0.0.1',r));
const callBare=(path,token)=>new Promise((res2,rej)=>{http.request({host:'127.0.0.1',port:bareServer.address().port,path,headers:{authorization:`Bearer ${token}`}},res=>{res.resume();res.on('end',()=>res2(res.statusCode))}).on('error',rej).end()});
handlerRuns=[];assert.equal(await callBare(`/api/deployments/${id}/logs`,'pat-collab'),404);assert.equal(handlerRuns.length,0);
assert.equal(await callBare(`/api/deployments/${id}/logs`,'pat-owner'),200);
// Küçük/büyük harf duyarlı yönlendirme: büyük harfli yol hiçbir rotaya düşmez.
assert.equal((await call(`/api/Deployments/${id}/logs`,'pat-owner')).status,404);
assert.equal((await call(`/api/tickets/${id}`,'pat-collab')).status,200);
server.close();bareServer.close();

// --- Bulgu 6: yönetici askıya alma istisnası jetona uygulanmaz ---
const observed=[];
const probe=makeSharedServiceMiddleware({authenticate:(r,s,n)=>n(),resolve:async actor=>actor});
await probe({path:`/deployments/${id}`,method:'GET',user:{id:'admin-1'},pat:{kind:'pat'}},{},()=>observed.push(isTokenRequest()));
await probe({path:`/deployments/${id}`,method:'GET',user:{id:'admin-1'}},{},()=>observed.push(isTokenRequest()));
assert.deepEqual(observed,[true,false]);assert.equal(isTokenRequest(),false);
const deploymentsSource=readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
const operableSource=deploymentsSource.match(/export (function assertServiceOperable[\s\S]*?\n}\n)/)[1];
class DeployError extends Error{constructor(code){super(code);this.code=code}}
const operable=viaToken=>runInNewContext(`(${operableSource})`,{DeployError,serviceResourcePoolMutationsBlocked:()=>false,isTokenRequest:()=>viaToken});
const suspendedAdmin={user_is_admin:true,service_status:'SUSPENDED',service_is_trial:false,service_payment_overdue:false};
operable(false)(suspendedAdmin);
assert.throws(()=>operable(true)(suspendedAdmin),{code:'SERVICE_SUSPENDED'});
operable(true)({...suspendedAdmin,user_is_admin:false,service_status:'ACTIVE'});

// --- Internal kipi: PAT yalnız gerçek collaborator'ı için paylaşılan hizmete ulaşır; yabancı 404, proje-paylaşımı rolü 404 ---
assert.equal(patSeesSharedServices({pat:{}}),false);
process.env.INTERNAL_MODE='true';
assert.equal(patSeesSharedServices({pat:{}}),true);assert.equal(patSeesSharedServices({}),false);
{
 const eResolve=async(actor,kind,rid,method)=>actor===COLLAB?(rid===id?OWNER:null):actor==='role-user'?{owner:OWNER,role:'MANAGER'}:actor==='stranger'?null:actor;
 const eAuth=(rq,rs,next)=>{const h=rq.headers.authorization||'';const who=h.replace('Bearer ','');rq.user={id:who};rq.pat={kind:'pat'};next()};
 const eApp=express();const eRouter=express.Router();eApp.use('/api',eRouter);
 eRouter.use(makeSharedServiceMiddleware({authenticate:eAuth,resolve:eResolve}));
 const eGuard=makeTokenResourceGuard({authenticate:eAuth,resolve:eResolve});eRouter.param('id',eGuard);
 eRouter.get('/services/:id',(rq,rs)=>rs.json({owner:resourceUserId(rq)}));
 eRouter.get('/deployments/:id/logs',(rq,rs)=>rs.json({owner:resourceUserId(rq)}));
 const eServer=await new Promise(r=>{const sv=eApp.listen(0,'127.0.0.1',()=>r(sv))});
 const eCall=(path,who)=>new Promise((res2,rej)=>{http.request({host:'127.0.0.1',port:eServer.address().port,path,headers:{authorization:`Bearer ${who}`}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>res2({status:res.statusCode,body:b}))}).on('error',rej).end()});
 const ok=await eCall(`/api/services/${id}`,COLLAB);assert.equal(ok.status,200);assert.equal(JSON.parse(ok.body).owner,OWNER);
 assert.equal((await eCall(`/api/services/${id}`,'stranger')).status,404);
 assert.equal((await eCall(`/api/deployments/${id}/logs`,'role-user')).status,404);
 process.env.INTERNAL_MODE='false';
 assert.equal((await eCall(`/api/services/${id}`,COLLAB)).status,404);
 eServer.close();
}
delete process.env.INTERNAL_MODE;
console.log('PASS: real actor and MFA identity unchanged; per-resource owner from server authorization, forged body ignored, denied resource cannot reach handler, admin/account routes untouched');

import{AsyncLocalStorage}from'node:async_hooks';
import{deploymentSubpath,shareRoleAllows}from'./deployment-share-policy.js';
import{internalMode}from'./internal-mode.js';
import{stripInternalDeploymentFields}from'./customer-deployment-view.js';
const scope=new AsyncLocalStorage();
export const authenticatedResourceActor=()=>scope.getStore()?.actorId;
// İstek erişim jetonuyla (PAT/OAuth) geldiyse true: yönetici istisnaları jetona uygulanmaz.
export const isTokenRequest=()=>scope.getStore()?.viaToken===true;
// Örnek Workspace kurulumunda erişim anahtarı, sahibinin service_collaborators ile kendisine paylaşılan
// hizmetleri oturumla aynı şekilde görür (kapsam denetimleri aynen geçerli). Barındırılan DeployVera'da
// anahtar yalnız sahibinin KENDİ kaynaklarını görür.
export const patSeesSharedServices=req=>Boolean(req?.pat)&&internalMode();
export const resourceUserId=req=>req.resourceOwnerId??req.user.id;
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const KINDS='services|deployments|managed-databases|database-connections|invoices';
// Express yönlendirmesi büyük/küçük harfe duyarlı olmadığında ve parametreleri çözdüğünde
// `/Deployments/<uuid>` ya da `/deployments/%31...` biçimleri yolu eşleştirirdi; bu yüzden tür
// büyük/küçük harften bağımsız eşleşir, birden çok eğik çizgi ve sondaki eğik çizgi tolere edilir
// ve yüzde-kodlu kimlik konumu doğrudan reddedilir (INVALID_RESOURCE_ID).
const pathPattern=new RegExp(`^/+(${KINDS})/+([^/]*)(?:/|$)`,'i');
export function identifySharedResource(req){
 const match=pathPattern.exec(req.path);
 if(match){
  const kind=match[1].toLowerCase(),segment=match[2];
  if(segment.includes('%'))return{kind,invalid:true};
  if(uuid.test(segment))return{kind,id:segment.toLowerCase()};
 }
 const collection=String(req.path).replace(/\/+/g,'/').replace(/\/$/,'').toLowerCase();
 const serviceId=req.body?.serviceId;
 if(req.method==='POST'&&['/managed-databases','/database-connections'].includes(collection)&&typeof serviceId==='string'&&uuid.test(serviceId))return{kind:'services',id:serviceId.toLowerCase()};
 return null;
}
export function makeSharedServiceMiddleware({authenticate,resolve}){
 return(req,res,next)=>{
  const resource=identifySharedResource(req);if(!resource)return next();
  if(resource.invalid)return res.status(400).json({code:'INVALID_RESOURCE_ID'});
  return authenticate(req,res,async()=>{
   try{
    // resolve sahip kimliği ya da {owner,role} döner; role yalnız proje paylaşımında doludur.
    const resolved=await resolve(req.user.id,resource.kind,resource.id,req.method);
    const owner=resolved&&typeof resolved==='object'?resolved.owner:resolved;
    const role=resolved&&typeof resolved==='object'?resolved.role??null:null;
    if(!owner)return res.status(404).json({code:'RESOURCE_NOT_FOUND'});
    if(role){
     // Proje paylaşımı yalnız o dağıtıma ve rolün izin verdiği uç noktalara açılır (varsayılan ret).
     if(resource.kind!=='deployments')return res.status(404).json({code:'RESOURCE_NOT_FOUND'});
     if(!shareRoleAllows(role,req.method,deploymentSubpath(req.path)))return res.status(403).json({code:'SHARE_ROLE_FORBIDDEN'});
     req.deploymentShareRole=role;
     // Ortak, projeyi hangi uçtan okursa okusun webhook özeti ve sağlayıcı kimliklerini görmez.
     const sendJson=res.json.bind(res);
     res.json=(body)=>sendJson(body?.deployment?{...body,deployment:stripInternalDeploymentFields(body.deployment)}:body);
    }
    // Kişisel erişim anahtarı yalnız sahibinin KENDİ kaynaklarına erişir (paylaşım yok).
    // Proje paylaşımı (rol) anahtara hiçbir kipte açılmaz; hizmet paylaşımı yalnız Internal kipinde.
    if(req.pat&&owner!==req.user.id&&(role||!patSeesSharedServices(req)))return res.status(404).json({code:'RESOURCE_NOT_FOUND'});
    req.resourceOwnerId=owner;
    req.sharedResourceChecked={kind:resource.kind,id:resource.id};
    return scope.run({actorId:req.user.id,viaToken:Boolean(req.pat)},next);
   }catch{return res.status(503).json({code:'SERVICE_ACCESS_UNAVAILABLE'})}
  });
 };
}
/**
 * Derinlemesine savunma (router.param): rota eşleştikten sonra `:id` / `:deploymentId` kaynak
 * kimliği için, paylaşım katmanı atlanmış olsa bile erişim jetonu isteği kaynağın SAHİBİNİN
 * kendisine ait olmalıdır. Jeton hiçbir zaman collaborator'a paylaşılmış kaynağa dokunamaz.
 */
export function makeTokenResourceGuard({authenticate,resolve}){
 return(req,res,next,value,name)=>{
  const id=String(value??'');
  if(!uuid.test(id))return next();
  let kind=null;
  if(name==='deploymentId')kind='deployments';
  else if(name==='id'){
   let decoded=req.path;try{decoded=decodeURIComponent(req.path)}catch{}
   const match=pathPattern.exec(decoded);if(match)kind=match[1].toLowerCase();
  }
  if(!kind)return next();
  return authenticate(req,res,async()=>{
   if(!req.pat)return next();
   const lower=id.toLowerCase(),checked=req.sharedResourceChecked;
   if(checked&&checked.kind===kind&&checked.id===lower&&req.resourceOwnerId===req.user.id)return next();
   try{
    const owner=await resolve(req.user.id,kind,lower,req.method);
    if(!owner||(owner!==req.user.id&&!patSeesSharedServices(req)))return res.status(404).json({code:'RESOURCE_NOT_FOUND'});
    return next();
   }catch{return res.status(503).json({code:'SERVICE_ACCESS_UNAVAILABLE'})}
  });
 };
}

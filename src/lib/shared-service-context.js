import{AsyncLocalStorage}from'node:async_hooks';
const scope=new AsyncLocalStorage();
export const authenticatedResourceActor=()=>scope.getStore()?.actorId;
export const resourceUserId=req=>req.resourceOwnerId??req.user.id;
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export function identifySharedResource(req){
 return null;
}
export function makeSharedServiceMiddleware({authenticate,resolve}){
 return(req,res,next)=>{
  const resource=identifySharedResource(req);if(!resource)return next();
  return authenticate(req,res,async()=>{
   try{
    if(!owner)return res.status(404).json({code:'RESOURCE_NOT_FOUND'});
    // Kişisel erişim anahtarı yalnız sahibinin KENDİ kaynaklarına erişir (paylaşım yok).
    req.resourceOwnerId=owner;
   }catch{return res.status(503).json({code:'SERVICE_ACCESS_UNAVAILABLE'})}
  });
 };
}

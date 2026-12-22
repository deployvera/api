export class PreviewAuthError extends Error {constructor(code,status=400){super(code);this.code=code;this.status=status}}
// Provider encrypted storage must be text; bcrypt limits passwords to 72 UTF-8 bytes.
export function previewCredentials(input){
 if(typeof input?.enabled!=='boolean')throw new PreviewAuthError('PREVIEW_AUTH_INVALID');
 if(!input.enabled)return {is_http_basic_auth_enabled:false};
 if(!/^[a-zA-Z0-9_.-]{3,40}$/.test(input.username??'')||typeof input.password!=='string'||input.password.length<12||Buffer.byteLength(input.password)>72||/[\x00-\x1f\x7f]/.test(input.password))throw new PreviewAuthError('PREVIEW_AUTH_INVALID');
 return {is_http_basic_auth_enabled:true,http_basic_auth_username:input.username,http_basic_auth_password:input.password};
}
export function makePreviewAuth({findDeployment,getApplication,setAuth,restartApplication,baseDomain,probe=async url=>{
 const r=await fetch(url,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(5000)});
 return r.status===401&&/^Basic\b/i.test(r.headers.get('www-authenticate')??'');
}}){
 const domain=String(baseDomain||'').replace(/^https?:\/\//,'').replace(/\/+$/,'').toLowerCase();
 const context=async(userId,id)=>{
  const d=await findDeployment(userId,id);if(!d)throw new PreviewAuthError('DEPLOYMENT_NOT_FOUND',404);
  if(!d.coolify_app_uuid)throw new PreviewAuthError('PREVIEW_AUTH_UNAVAILABLE',409);
  const app=await getApplication(d.coolify_app_uuid,d);
  return {d,app};
 };
 const support=({d,app})=>{
  if(d.exposure==='PRIVATE')return 'PREVIEW_AUTH_PRIVATE';
  if(app.build_pack==='dockercompose')return 'PREVIEW_AUTH_COMPOSE';
  if(app.settings?.is_container_label_readonly_enabled===false)return 'PREVIEW_AUTH_CUSTOM_LABELS';
  const urls=String(app.fqdn||d.domain||'').split(',').filter(Boolean);
  if(!urls.length||!urls.every(v=>{try{return new URL(v.trim()).protocol==='https:'}catch{return false}}))return 'PREVIEW_AUTH_HTTPS';
  return null;
 };
 const get=async(userId,id)=>{
  const ctx=await context(userId,id),reason=support(ctx);const configured=ctx.app.is_http_basic_auth_enabled===true;
  let liveProtected=null;
  // Probe only the platform-controlled wildcard zone, never customer-supplied
  // hosts, IPs, redirects or credentials. No remote response body is read.
  try {const url=new URL(ctx.d.domain);if(domain&&url.protocol==='https:'&&url.hostname.endsWith('.'+domain)&&!url.port&&!url.username&&!url.password)liveProtected=await probe(url.origin)}catch{}
  return {supported:!reason,reason,configured,username:String(ctx.app.http_basic_auth_username||'preview'),liveProtected};
 };
 const set=async(userId,id,input)=>{
  const ctx=await context(userId,id);const reason=support(ctx);if(reason)throw new PreviewAuthError(reason,409);
  if(ctx.d.service_status&&ctx.d.service_status!=='ACTIVE')throw new PreviewAuthError('PREVIEW_AUTH_UNAVAILABLE',409);
  if(['QUEUED','BUILDING','STARTING'].includes(ctx.d.status))throw new PreviewAuthError('BUILD_BUSY',409);
  const settings=previewCredentials(input);
  try{await setAuth(ctx.d.coolify_app_uuid,settings,ctx.d);}
  catch(error){throw error?.code==='ENGINE_NO_TRAFFIC_YET'?new PreviewAuthError('PREVIEW_AUTH_UNAVAILABLE',409):error}
  await restartApplication(ctx.d.coolify_app_uuid,ctx.d);
  return {configured:input.enabled,applying:true};
 };
 return {get,set};
}

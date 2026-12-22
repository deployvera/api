import crypto from 'node:crypto';
import redis from '../config/redis.js';
import {findDeployment} from './deployments.js';
import {brokerRequest,WorkspaceError} from './broker-client.js';

export {WorkspaceError};
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
export function workspaceBody(action,payload={}) {
  const allowed=new Set(['authorize','terminalOpen','terminalRead','terminalWrite','terminalResize','terminalClose','list','download','upload','mkdir','delete']);
  if(!allowed.has(action))throw new WorkspaceError('WORKSPACE_INPUT_INVALID',400);
  const clean={action};
  for(const key of ['path','session','cursor','data','rows','cols'])if(payload[key]!==undefined)clean[key]=payload[key];
  if(clean.path!==undefined&&(typeof clean.path!=='string'||clean.path.length>1024||clean.path.startsWith('/')||clean.path.split('/').includes('..')||/[\x00-\x1f\x7f]/.test(clean.path)))throw new WorkspaceError('WORKSPACE_PATH_INVALID',400);
  if(clean.data!==undefined&&(typeof clean.data!=='string'||clean.data.length>7_000_000))throw new WorkspaceError('WORKSPACE_TOO_LARGE',413);
  return clean;
}
export async function workspaceTarget(userId,id) {
  const item=await findDeployment(userId,id);
  if(!item)throw new WorkspaceError('DEPLOYMENT_NOT_FOUND',404);
  if(item.status!=='LIVE'||item.service_status!=='ACTIVE'||item.service_payment_overdue)throw new WorkspaceError('WORKSPACE_NOT_RUNNING');
  if((item.coolify_resource_kind||'APPLICATION')!=='APPLICATION'||!item.coolify_app_uuid)throw new WorkspaceError('WORKSPACE_UNSUPPORTED');
  if(!process.env.WORKSPACE_BROKER_URL||!process.env.WORKSPACE_BROKER_SECRET)throw new WorkspaceError('WORKSPACE_UNAVAILABLE',503);
  return item;
}
const ticketKey=token=>`workspace:grant:${digest(String(token))}`;
export async function authorizeWorkspace(actorId,item) {
  const token=crypto.randomBytes(32).toString('hex');
  await redis.set(ticketKey(token),JSON.stringify({actorId,id:item.id,owner:item.user_id,resource:item.coolify_app_uuid}),{EX:300});
  return {token,expiresInSeconds:300};
}
export async function checkWorkspaceTicket(actorId,item,token) {
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw new WorkspaceError('WORKSPACE_SESSION_EXPIRED',401);
  let grant;try{grant=JSON.parse(await redis.get(ticketKey(token)));}catch{}
  if(!grant||grant.actorId!==actorId||grant.id!==item.id||grant.owner!==item.user_id||grant.resource!==item.coolify_app_uuid)throw new WorkspaceError('WORKSPACE_SESSION_EXPIRED',401);
}
export async function workspaceAction(actorId,item,input) {
  return brokerRequest('/workspace',{...workspaceBody(input.action,input),actor:actorId,deployment:item.id,owner:item.user_id,resource:item.coolify_app_uuid});
}

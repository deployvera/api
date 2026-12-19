import assert from "node:assert/strict";
import { activityAction, activityRoute, activityTarget, requestPath } from "./activity-classification.js";

const request = (method, url, params = {}) => ({
  method,
  originalUrl: `/api${url}?token=must-not-be-logged`,
  params,
  route: { path: url.replace(params.id || "__never__", ":id") },
});

{
  const req = request("POST", "/deployments/123/deploy", { id: "123" });
  assert.equal(requestPath(req), "/deployments/123/deploy");
  assert.equal(activityAction(requestPath(req)), "DEPLOYMENT_DEPLOY");
  assert.deepEqual(activityTarget(req), { type: "deployment", id: "123" });
  assert.equal(activityRoute(req), "/deployments/:id/deploy");
}

assert.equal(activityAction("/change-password"), "PASSWORD_CHANGE");
assert.equal(activityAction("/admin/users"), "ADMIN_ACCESS_DENIED");
assert.equal(activityAction("/deployments/x/envs/bulk"), "ENV_UPDATE");
assert.equal(activityAction("/assistant-tokens"), "ASSISTANT_TOKEN_CREATE");
assert.equal(activityAction("/assistant-tokens/abc"), "ASSISTANT_TOKEN_REVOKE");
assert.deepEqual(activityTarget({ params: { id: "abc" } }, "/assistant-tokens/abc"), { type: "assistant_token", id: "abc" });
assert.equal(activityAction("/unknown-write"), "USER_MUTATION");
assert.equal(activityAction("/managed-databases/d1/backups/abcdefgh12/restore"), "DATABASE_RESTORE");
assert.equal(activityAction("/managed-databases/d1/restore"), "DATABASE_RESTORE");
assert.equal(activityAction("/deployments/d1/backups/config/s1/restore"), "PROJECT_RESTORE");
assert.equal(activityAction("/deployments/d1/backups/volumes/restore"), "PROJECT_RESTORE");
assert.equal(activityAction("/deployments/d1/backups"), "PROJECT_BACKUP");
assert.equal(activityAction("/managed-databases/d1/backups"), "DATABASE_UPDATE");
assert.equal(requestPath({ originalUrl: "/api/me?password=secret" }), "/me");

console.log("activity smoke: routes are classified without query/body data");

const {readFileSync}=await import('node:fs');const {runInNewContext}=await import('node:vm');
const source=readFileSync(new URL('./activity.js',import.meta.url),'utf8').match(/export (function userActivityMiddleware[\s\S]*)/)[1];
for(const[method,path,status,expected]of[['POST','/deployments/x/sync',200,0],['POST','/deployments/x/sync',502,1],['POST','/assistant/ask',200,0],['POST','/assistant/ask',429,0],['POST','/measurement/journey/authenticated',204,0],['POST','/measurement/journey/authenticated',429,1],['POST','/measurement/visit',204,0],['POST','/dns/check',200,0],['POST','/domains/connections/x/check',200,0],['POST','/domains/connections/x/check',502,1],['POST','/dns/auto-setup',200,1],['POST','/deployments/inspect-repository',200,0],['POST','/deployments/repository-branches',200,0],['PUT','/measurement/consent',204,1],['POST','/assistant-tokens',201,1],['POST','/deployments/x/deploy',200,1],['PATCH','/deployments/x/envs',200,1],['GET','/admin/users',403,1]]){let records=0,finish;const middleware=runInNewContext(`(${source})`,{requestPath:req=>req.url,MUTATING_METHODS:new Set(['POST','PUT','PATCH','DELETE']),recordUserActivity:async()=>{records++},clientIp:()=>'192.0.2.1',captureLifecycleFromRequest:()=>Promise.resolve(false),console});middleware({method,url:path,user:{id:'fixture'}},{statusCode:status,once:(_name,fn)=>{finish=fn}},()=>{});finish();assert.equal(records,expected,`${method} ${path} ${status}`)}
const { requestPath: realRequestPath, activityAction: realAction, activityTarget: realTarget } = await import("./activity-classification.js");
assert.equal(realRequestPath({ originalUrl: "/API/Deployments//abc/Stop?x=1" }), "/deployments/abc/Stop");
assert.equal(realAction("/deployments/abc/STOP"), "DEPLOYMENT_CONTROL");
assert.equal(realTarget({ params: {} }, realRequestPath({ originalUrl: "/api/Deployments/abc/stop" })).type, "deployment");
console.log('PASS successful automatic sync and read-only Veyra chat excluded; failures, deployments, env changes and unauthorized admin access remain audited');

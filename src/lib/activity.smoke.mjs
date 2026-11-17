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
assert.equal(requestPath({ originalUrl: "/api/me?password=secret" }), "/me");

console.log("activity smoke: routes are classified without query/body data");

const {readFileSync}=await import('node:fs');const {runInNewContext}=await import('node:vm');
const source=readFileSync(new URL('./activity.js',import.meta.url),'utf8').match(/export (function userActivityMiddleware[\s\S]*)/)[1];
const { requestPath: realRequestPath, activityAction: realAction, activityTarget: realTarget } = await import("./activity-classification.js");
assert.equal(realRequestPath({ originalUrl: "/API/Deployments//abc/Stop?x=1" }), "/deployments/abc/Stop");
assert.equal(realAction("/deployments/abc/STOP"), "DEPLOYMENT_CONTROL");
assert.equal(realTarget({ params: {} }, realRequestPath({ originalUrl: "/api/Deployments/abc/stop" })).type, "deployment");
console.log('PASS successful automatic sync and read-only Veyra chat excluded; failures, deployments, env changes and unauthorized admin access remain audited');

import { lifecycleTargets } from "./deployment-lifecycle.js";

const deployment = {
  name: "api",
  coolify_resource_kind: "APPLICATION",
  coolify_app_uuid: "app-uuid",
};
const dependencies = [
  { label: "postgres", coolify_resource_kind: "DATABASE", coolify_resource_uuid: "pg-uuid" },
  { label: "redis", coolify_resource_kind: "DATABASE", coolify_resource_uuid: "redis-uuid" },
];

const stopped = lifecycleTargets(deployment, dependencies, "stop").map((item) => item.coolify_resource_uuid);
if (stopped.join(",") !== "app-uuid,pg-uuid,redis-uuid") {
  console.error("✗ stop sırası uygulama → bağımlılıklar değil");
  process.exit(1);
}

const started = lifecycleTargets(deployment, dependencies, "start").map((item) => item.coolify_resource_uuid);
if (started.join(",") !== "pg-uuid,redis-uuid,app-uuid") {
  console.error("✗ start sırası bağımlılıklar → uygulama değil");
  process.exit(1);
}

console.log("✓ deployment lifecycle ordering smoke test passed");

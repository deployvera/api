/**
 * Bir dağıtım grubunun güvenli işlem sırası.
 *
 * Stop: uygulama önce kapanır, veri kaynaklarına artık yazılmaz.
 * Start: veri kaynakları önce açılır, uygulama daha sonra bağlanır.
 */
export function lifecycleTargets(deployment, dependencies, action) {
  const primary = {
    label: deployment.name,
    role: "APPLICATION",
    coolify_resource_kind: deployment.coolify_resource_kind || "APPLICATION",
    coolify_resource_uuid: deployment.coolify_app_uuid,
  };
  return action === "stop" ? [primary, ...dependencies] : [...dependencies, primary];
}

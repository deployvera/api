/**
 * "Terminal ve dosyalar" aracı yalnız konteyner çalışma alanı aracısı (scripts/ops/workspace-broker) kuruluysa
 * çalışır. Panel, kurulu olmayan ortamda (ör. Örnek Workspace) düğmeyi sessizce kapatmak yerine nedenini göstersin
 * diye bu bilgiyi dağıtım yanıtına `workspace_broker_configured` olarak koyarız. Değerler (URL, sır, CA) asla sızmaz.
 * `workspaceAction` ile aynı koşul: https adresi + sır + CA.
 */
export function workspaceBrokerConfigured(env = process.env) {
  try {
    return new URL(String(env.WORKSPACE_BROKER_URL || "")).protocol === "https:"
      && Boolean(env.WORKSPACE_BROKER_SECRET) && Boolean(env.WORKSPACE_BROKER_CA);
  } catch { return false; }
}

/**
 * Motor dağıtımı için git kaynağı + kısa ömürlü okuma belirteci. Belirteç her çağrıda sağlayıcıdan üretilir
 * (GitHub/GitLab: bağlı hesabın yenilenen erişim belirteci; Gitea: klon vekilinin kimlik bilgisi) ve ASLA kalıcı yazılmaz/loglanmaz.
 * Dönüş: { url, token } — token herkese açık depoda null. Desteklenmeyen kaynak: EngineRuntimeError(UNSUPPORTED_SOURCE).
 */
import { EngineRuntimeError } from "./engine-runtime.js";

// Sağlayıcı modülleri (şifreleme anahtarı vb. ister) yalnız gerçekten gerektiğinde yüklenir.
const loadProviders = async () => ({
  github: await import("./github.js"), gitlab: await import("./gitlab.js"), giteaOAuth: await import("./gitea-oauth.js"),
});

export async function engineGitSource(deployment, injected = null) {
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  const url = String(deployment.repo_url || "");
  if (provider === "PUBLIC") return { url, token: null };
  const deps = injected ?? await loadProviders();
  if (provider === "GITHUB") return { url, token: await deps.github.readToken(deployment.user_id) };
  if (provider === "GITLAB") return { url, token: await deps.gitlab.readToken(deployment.user_id) };
  if (provider === "GITEA" && deployment.source_project_id) {
    // Klon vekili: URL'deki parola belirteç olarak ayrılır, URL kimlik bilgisiz kalır.
    const clone = new URL(await deps.giteaOAuth.repositoryCloneUrl(deployment.user_id, deployment.source_project_id));
    const token = decodeURIComponent(clone.password);
    clone.username = ""; clone.password = "";
    return { url: clone.toString(), token: token || null };
  }
  throw new EngineRuntimeError("UNSUPPORTED_SOURCE");
}

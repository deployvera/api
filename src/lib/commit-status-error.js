// Commit karşılaştırması başarısız olduğunda panele giden kısa, kararlı hata sınıfı.
// null: karşılaştırma bu kaynak için sunulmuyor (hata değil); durum "unknown" kalır.
const RECONNECT = /^(GITHUB|GITLAB|GITEA)_(NOT_CONNECTED|RECONNECT_REQUIRED)$/;
const FORBIDDEN = /^(GITHUB|GITLAB|GITEA)_REPO_FORBIDDEN$/;

export function commitSourceError(code) {
  const value = String(code || "");
  if (value === "COMMIT_DEPLOY_UNSUPPORTED") return null;
  if (RECONNECT.test(value)) return "GIT_RECONNECT_REQUIRED";
  if (FORBIDDEN.test(value)) return "GIT_ACCESS_FORBIDDEN";
  if (value === "GITHUB_RATE_LIMITED") return "GIT_RATE_LIMITED";
  return "GIT_CONNECTION_UNAVAILABLE";
}

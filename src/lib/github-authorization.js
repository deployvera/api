const API_VERSION = "2022-11-28";

export function findAuthorizedRepository(repositories, repoUrl) {
  const normalized = String(repoUrl || "")
    .replace(/\.git$/i, "")
    .replace(/\/$/, "")
    .toLowerCase();
  return (Array.isArray(repositories) ? repositories : []).find((repository) =>
    String(repository?.htmlUrl || "").toLowerCase() === normalized,
  ) ?? null;
}

/** GitHub App kullanıcı grant'ını (erişim + yenileme tokenlarıyla birlikte) siler. */
export function grantRevocationRequest(clientId, clientSecret, accessToken) {
  if (!clientId || !clientSecret || !accessToken) {
    throw new TypeError("GitHub client kimlik bilgileri ve access token zorunludur");
  }

  return {
    url: `https://api.github.com/applications/${encodeURIComponent(clientId)}/grant`,
    options: {
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "DeployVera",
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(15_000),
    },
  };
}

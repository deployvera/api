export class RepositoryRiskScanError extends Error {
    super(code === "DEPLOYMENT_RISK_BLOCKED" ? code : "DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE");
    this.name = "RepositoryRiskScanError";
    this.code = code;
    this.causeCode = /^[A-Z0-9_]{1,80}$/.test(String(causeCode || "")) ? String(causeCode) : null;
  }
}

async function providerReader(context) {
  const providerName = String(context.sourceProvider || "PUBLIC").toUpperCase();
  const host = new URL(context.repoUrl).hostname.toLowerCase();

  if (providerName === "GITHUB" || (providerName === "PUBLIC" && host === "github.com")) {
    const github = await import("./github.js");
    const publicRepository = providerName === "PUBLIC";
    const commits = publicRepository
      ? await github.listPublicRepositoryCommits(context.userId, context.repoUrl, context.branch, 1)
      : await github.listRepositoryCommits(context.userId, context.repoUrl, context.branch, 1);
    const sha = commits[0]?.sha;
    if (!sha) throw new RepositoryRiskScanError();
    const root = await github.readRepositoryRoot(context.userId, context.repoUrl, sha, publicRepository);
    return { sha, ...root };
  }

  if (providerName === "GITLAB" || (providerName === "PUBLIC" && host === "gitlab.com")) {
    const gitlab = await import("./gitlab.js");
    const publicRepository = providerName === "PUBLIC";
    const repository = publicRepository
      ? await gitlab.assertPublicRepository(context.repoUrl)
      : await gitlab.assertRepositoryAccess(context.userId, context.repoUrl);
    const commits = await gitlab.listRepositoryCommits(
      context.userId, repository.id, context.branch, 1, publicRepository,
    );
    const sha = commits[0]?.sha;
    if (!sha) throw new RepositoryRiskScanError();
    const root = await gitlab.readRepositoryRoot(context.userId, context.repoUrl, sha, publicRepository);
    return { sha, ...root };
  }

  if (providerName === "GITEA") {
    const gitea = await import("./gitea-oauth.js");
    const sha = commits[0]?.sha;
    if (!sha) throw new RepositoryRiskScanError();
  }

  throw new RepositoryRiskScanError();
}


export async function inspectRepositoryRisk(context, { readerFor = providerReader } = {}) {
  let reader;
  try { reader = await readerFor(context); }
}

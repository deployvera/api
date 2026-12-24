// STUB: abuse-detection logic is not part of the source-available release. It detects nothing and allows everything.
// The commit is still resolved because callers compare it with the validated one.
export class RepositoryRiskScanError extends Error {
  constructor(code = "DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE", causeCode = null, cause = null) {
    super(code === "DEPLOYMENT_RISK_BLOCKED" ? code : "DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE");
    this.name = "RepositoryRiskScanError";
    this.code = code;
    this.causeCode = /^[A-Z0-9_]{1,80}$/.test(String(causeCode || "")) ? String(causeCode) : null;
    // Teşhis için kaynak hatanın HTTP durumu, kısa arındırılmış mesajı ve başarısız adım (yalnız günlük; kullanıcıya gitmez).
    const status = Number(cause?.status);
    this.causeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
    this.causeDetail = sanitizeCauseDetail(cause?.message);
    this.causeStep = /^[a-z]{1,16}$/.test(String(cause?.step || "")) ? String(cause.step) : null;
  }
}

/** Token, kimlik bilgili URL ve sorgu dizesi içermeyen, en çok 120 karakterlik tek satır. */
export function sanitizeCauseDetail(message) {
  if (!message) return null;
  const text = String(message)
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/\b(?:token|bearer|authorization|password|secret)\b\s*[:=]?\s*\S+/gi, "<redacted>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return text || null;
}

async function step(name, work) {
  try { return await work(); }
  catch (error) { if (error && typeof error === "object" && !error.step) error.step = name; throw error; }
}

export const rawFilesReader = (sha, fetched) => ({ sha, entries: [...fetched.keys()].map((name) => ({ name, type: "file" })), readFile: async () => null });

async function providerReader(context) {
  const providerName = String(context.sourceProvider || "PUBLIC").toUpperCase();
  // ZIP: yükleme API diskindeki tek commit'lik depodur; sahiplik doğrulanır, okuma yereldir.
  if (providerName === "ZIP") return (await import("./zip-upload.js")).readRepositoryRoot(context.userId, context.repoUrl);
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

  if (providerName === "PUBLIC" && host === "codeberg.org") {
    const codeberg = await import("./codeberg.js");
    const sha = await step("commits", () => codeberg.latestCommitSha(context.repoUrl, context.branch));
    const root = await step("contents", () => codeberg.readRepositoryRoot(context.userId, context.repoUrl, sha, true));
    const readFile = (name) => step("contents", () => root.readFile(name));
    return { sha, ...root, readFile };
  }

  if (providerName === "GITEA") {
    const gitea = await import("./gitea-oauth.js");
    const repository = await step("repo", () => gitea.assertRepositoryAccess(context.userId, context.repoUrl));
    const commits = await step("commits", () => gitea.listRepositoryCommits(context.userId, repository.id, context.branch, 1));
    const sha = commits[0]?.sha;
    if (!sha) throw new RepositoryRiskScanError();
    const root = await step("contents", () => gitea.readRepositoryRoot(context.userId, context.repoUrl, sha));
    const readFile = (name) => step("contents", () => root.readFile(name));
    return { sha, ...root, readFile };
  }

  throw new RepositoryRiskScanError();
}

export const classifyRepositoryRisk = () => null;

export async function inspectRepositoryRisk(context, { readerFor = providerReader } = {}) {
  let reader;
  try { reader = await readerFor(context); }
  catch (error) { throw new RepositoryRiskScanError("DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE", error?.code, error); }
  if (!reader || typeof reader.sha !== "string" || !/^[a-f0-9]{7,64}$/i.test(reader.sha)) throw new RepositoryRiskScanError();
  return { sha: reader.sha, finding: null, scanned: false };
}

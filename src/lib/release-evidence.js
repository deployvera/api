const date = value => {
  const parsed = value ? new Date(value) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
};

/** A cancelled attempt finishing is not evidence of a successful publication. */
export function releaseEvidence(builds) {
  const latest = builds[0];
  const published = builds.find(build => build.status === "finished");
  return {
    attempt: latest ? {
      id: String(latest.deployment_uuid || ""),
      status: String(latest.status || "unknown").toLowerCase(),
      commit: /^[a-f\d]{7,40}$/i.test(latest.commit || "") ? latest.commit : null,
      createdAt: date(latest.created_at),
      finishedAt: date(latest.finished_at),
    } : null,
    publishedAt: published ? date(published.finished_at) : null,
  };
}

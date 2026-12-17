const date = value => {
  const parsed = value ? new Date(value) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
};

/**
 * Derleme süresi: başarılı yayını üreten derlemenin başlangıç ve bitiş zamanından.
 * Zaman damgası eksik ya da tutarsızsa null (e-postada "Bilinmiyor").
 */
export function buildDurationMs(build) {
  const start = Date.parse(build?.started_at ?? build?.created_at ?? "");
  const end = Date.parse(build?.finished_at ?? "");
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

const firstLine = value => (typeof value === "string" && value.trim() ? value.trim().split("\n")[0].trim().slice(0, 200) : null);

/** A cancelled attempt finishing is not evidence of a successful publication. */
export function releaseEvidence(builds) {
  const latest = builds[0];
  const published = builds.find(build => build.status === "finished");
  return {
    attempt: latest ? {
      id: String(latest.deployment_uuid || ""),
      status: String(latest.status || "unknown").toLowerCase(),
      commit: /^[a-f\d]{7,40}$/i.test(latest.commit || "") ? latest.commit : null,
      // Panel listesinde satır başına gösterilir: yalnız ilk satır, kısa.
      commitMessage: firstLine(latest.commit_message),
      createdAt: date(latest.created_at),
      startedAt: date(latest.started_at),
      finishedAt: date(latest.finished_at),
    } : null,
    publishedAt: published ? date(published.finished_at) : null,
    publishedBuildMs: buildDurationMs(published),
  };
}

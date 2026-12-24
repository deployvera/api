/**
 * Yalnız yayındaki sürümden hemen önceki tek başarılı derlemenin imajına
 * geri dönülebilir; başarısız derlemeler veya daha eski sürümler sunulmaz.
 */
export const COMMIT_TAG_RE = /^[0-9a-f]{7,64}$/i;
export const commitMatches = (a, b) => {
  const x = String(a || "").trim().toLowerCase();
  const y = String(b || "").trim().toLowerCase();
  return Boolean(
    x && y && (x === y || (x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x)))),
  );
};

export function selectRollbackOptions(raw, historyRaw) {
  const images = Array.isArray(raw?.images) ? raw.images : [];
  const validImages = images.filter((image) => COMMIT_TAG_RE.test(String(image?.tag || "").trim()));
  const history = Array.isArray(historyRaw) ? historyRaw : (historyRaw?.deployments ?? []);
  const finishedCommits = history
    .filter(
      (entry) =>
        String(entry?.status || "").toLowerCase() === "finished" &&
        COMMIT_TAG_RE.test(String(entry?.commit || "").trim()),
    )
    .map((entry) => String(entry.commit).trim());

  const currentTag = COMMIT_TAG_RE.test(String(raw?.current || "").trim())
    ? String(raw.current).trim()
    : String(validImages.find((image) => image.is_current === true)?.tag || "").trim();
  const liveCommit = currentTag || finishedCommits[0] || "";
  const previousSuccessfulCommit =
    finishedCommits.find((commit) => liveCommit && !commitMatches(commit, liveCommit)) || "";

  const result = [];
  let pickedPrevious = false;
  for (const image of validImages) {
    const tag = String(image.tag).trim();
    const isCurrent =
      image.is_current === true ||
      (Boolean(raw?.current) && commitMatches(tag, raw.current)) ||
      (Boolean(liveCommit) && commitMatches(tag, liveCommit));
    if (isCurrent) {
      result.push({
        commit: tag,
        shortCommit: tag.slice(0, 7),
        createdAt: image.created_at ? String(image.created_at) : null,
        isCurrent: true,
      });
      continue;
    }
    if (!pickedPrevious && previousSuccessfulCommit && commitMatches(tag, previousSuccessfulCommit)) {
      pickedPrevious = true;
      result.push({
        commit: tag,
        shortCommit: tag.slice(0, 7),
        createdAt: image.created_at ? String(image.created_at) : null,
        isCurrent: false,
      });
    }
  }
  return result;
}


/** `build_id` değeri olarak "previous": yayındaki sürümden hemen önceki bilinen-iyi (başarıyla tamamlanmış) sürüm. */
export const ROLLBACK_PREVIOUS = "previous";

/**
 * "Önceki bilinen-iyi sürüm" için Coolify build kimliği: rollback seçeneklerindeki (imajı sunucuda duran) tek
 * canlı-olmayan commit'in en yeni BAŞARIYLA TAMAMLANMIŞ derlemesi. Başarısız/iptal derlemeler hiç seçilmez.
 * history: Coolify uygulama dağıtım listesi (en yeni önce). Bulunamazsa null.
 */
export function previousKnownGoodBuild(options, history) {
  const target = (Array.isArray(options) ? options : []).find((option) => option && !option.isCurrent);
  if (!target) return null;
  const list = Array.isArray(history) ? history : (history?.deployments ?? []);
  const entry = list.find(
    (item) =>
      String(item?.status || "").toLowerCase() === "finished" &&
      commitMatches(item?.commit, target.commit) &&
      typeof item?.deployment_uuid === "string" && item.deployment_uuid,
  );
  return entry ? { buildId: entry.deployment_uuid, commit: target.commit, shortCommit: target.shortCommit } : null;
}

/**
 * Panelin "eski sürüme dön" listesi: yalnız düğmenin görünüp görünmeyeceğini belirler. Coolify bu listeyi
 * sunucudaki tüm imajları tarayarak üretir ve yükte 90+ sn sürebilir; geçici sağlayıcı hatası 503 + yönetici
 * e-postası yerine boş liste döner (düğme o an gizlenir). Geri dönüşün kendisi (POST) hatayı eskisi gibi verir.
 */
export async function rollbackOptionsForPanel(load, { isTransient, warn }) {
  try {
    return await load();
  } catch (error) {
    if (!isTransient(error)) throw error;
    warn(`[rollback] seçenekler geçici olarak alınamadı (Coolify ${error.status ?? "?"}); boş liste döndü`);
    return [];
  }
}

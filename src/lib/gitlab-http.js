import { retryIdempotent } from "./gitea-upstream.js";

/** GitLab HTTP katmanı: veritabanı/Redis bağımlılığı yok, smoke testlerde doğrudan içe aktarılır. */
export class GitLabError extends Error {
  constructor(code, message = code, status = null) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** 4xx kodları (403/404) 4xx sınıfında kalır; yalnız 5xx/ağ hataları GITLAB_UNAVAILABLE olur ve yöneticiye e-posta üretir. */
export function codeForStatus(status) {
  if (status === 401) return "GITLAB_RECONNECT_REQUIRED";
  if (status === 403 || status === 404) return "GITLAB_REPO_FORBIDDEN";
  if (status === 400 || status === 422) return "GITLAB_REQUEST_REJECTED";
  return "GITLAB_UNAVAILABLE";
}

export async function parseResponse(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload.message || payload.error_description || payload.error || `GitLab HTTP ${response.status}`;
    const message = response.status === 404
      ? "GitLab deposu veya dalı bulunamadı"
      : String(detail);
    throw new GitLabError(codeForStatus(response.status), message, response.status);
  }
  return payload;
}

/** Günlük için güvenli özet: yalnız yol (sorgu dizesi ve kimlik bilgisi yok), durum ve hata türü. */
export function describeFailure(method, path, error) {
  const route = String(path).split("?")[0].slice(0, 120);
  const cause = error?.cause?.code || error?.code || error?.name || "error";
  return `[gitlab] ${method} ${route} -> ${error?.status ?? "no-response"} ${cause}`;
}

/**
 * `retry` yalnız idempotent GET içindir: ağ hatası, zaman aşımı ve 502/503/504'te en çok 3 deneme.
 * `deps` yalnız testler içindir (fetch, sleep, log).
 */
export async function gitlabRequest(origin, path, token, { retry = false, ...options } = {}, deps = {}) {
  if (!origin) throw new GitLabError("GITLAB_NOT_CONFIGURED");
  const doFetch = deps.fetch ?? globalThis.fetch;
  const log = deps.log ?? ((line) => console.warn(line));
  const method = options.method || "GET";
  if (retry && method !== "GET") throw new Error("retry yalnız GET için");
  const send = () => doFetch(`${origin}/api/v4${path}`, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  try {
    const response = retry ? await retryIdempotent(send, { sleep: deps.sleep }) : await send();
    return { payload: await parseResponse(response), headers: response.headers };
  } catch (error) {
    if (error instanceof GitLabError) {
      if (error.code === "GITLAB_UNAVAILABLE") log(describeFailure(method, path, error));
      throw error;
    }
    const wrapped = new GitLabError("GITLAB_UNAVAILABLE", `GitLab bağlantı hatası: ${error?.cause?.code || error?.name || "ağ"}`);
    log(describeFailure(method, path, error));
    throw wrapped;
  }
}

/** Yenileme belirteci reddedildi (iptal/kullanılmış): kullanıcı hesabı yeniden bağlamalı, bu bir kesinti değildir. */
export function refreshFailure(error) {
  if (error instanceof GitLabError && [400, 401].includes(error.status)) {
    return new GitLabError("GITLAB_RECONNECT_REQUIRED", "GitLab oturumunun yenileme süresi dolmuş; hesabınızı yeniden bağlayın", error.status);
  }
  return error;
}

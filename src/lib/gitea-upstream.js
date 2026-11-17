// Gitea kaynağına giden çağrıların ortak yardımcıları: kalıcı bağlantı (keep-alive),
// yalnız idempotent çağrılar için sınırlı yeniden deneme ve geçici hata sınıflaması.
// `undici` yüklü değilse (ör. salt-okunur test ortamı) küresel fetch'e düşer.

let undici = null;
try { undici = await import("undici"); } catch { undici = null; }

const agent = undici
  ? new undici.Agent({ keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000, connections: 32, connect: { timeout: 5_000 } })
  : null;

// Küresel fetch değiştirilmişse (testler) o kullanılır; aksi hâlde keep-alive Agent'lı undici.fetch.
const nativeFetch = globalThis.fetch;

/** Gitea kaynağı için kalıcı bağlantılı fetch. */
export function giteaFetch(url, init = {}) {
  if (globalThis.fetch !== nativeFetch || !agent) return globalThis.fetch(url, init);
  return undici.fetch(url, { ...init, dispatcher: agent });
}

export const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const CONNECT_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT",
]);

export const isTransientStatus = (status) => TRANSIENT_STATUSES.has(Number(status));

/** Ağ/bağlantı hatası, zaman aşımı ya da 502/503/504 kaynaklı GITEA_UNAVAILABLE mi? İstemci iptali geçici sayılmaz. */
export function isTransientError(error) {
  if (!error || error.name === "AbortError") return false;
  if (error.code === "GITEA_UNAVAILABLE") return error.status == null || isTransientStatus(error.status);
  if (error.name === "TimeoutError") return true;
  const code = error.code || error.cause?.code;
  // fetch ağ hatası TypeError("fetch failed") fırlatır; diğer TypeError'lar kod hatasıdır, geçici sayılmaz.
  return CONNECT_CODES.has(code) || (error instanceof TypeError && error.message === "fetch failed");
}

const defaultSleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * `attempt(n)` en fazla `retries` kez daha çağrılır (300-1000 ms bekleme). YALNIZ idempotent çağrılar için:
 * gövde akıtılmaya başlamadan önce (başlıklar gelmeden) ve yalnız geçici hatada yeniden dener.
 * Geçici durumdaki Response döndüyse son denemenin yanıtı çağırana verilir.
 */
export async function retryIdempotent(attempt, { retries = 2, signal, sleep = defaultSleep, random = Math.random } = {}) {
  for (let n = 0; ; n += 1) {
    let value; let error; let failed = false;
    try { value = await attempt(n); } catch (caught) { error = caught; failed = true; }
    const transient = failed ? isTransientError(error) : isTransientStatus(value?.status);
    if (!transient || n >= retries || signal?.aborted) {
      if (failed) throw error;
      return value;
    }
    if (!failed) await value?.body?.cancel?.();
    await sleep(300 + Math.floor(random() * 700), signal);
  }
}

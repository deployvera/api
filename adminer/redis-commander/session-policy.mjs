// Redis Commander gateway/worker kuralları. Bağımlılıksız saf modül: hem
// gateway/worker hem de host-api'nin smoke testi aynı kuralları kullanır.
import crypto from 'node:crypto';

export const TICKET_PREFIX = 'redisadmin:ticket:';
export const SESSION_COOKIE = 'dv_redis';
export const MAX_SESSIONS = 10;
// Tek hesap ortak havuzu dolduramasın: yeni oturum aynı hesabın en eskisini kapatır.
export const MAX_SESSIONS_PER_OWNER = 3;
export const MAX_SESSION_SECONDS = 1800;

const TICKET = /^[A-Za-z0-9_-]{43}$/;
// Coolify konteyner adı (uuid) ya da test için "localhost"; IP/alan adı yok.
const HOST = /^[a-zA-Z0-9_-]{1,100}$/;
const SESSION_PATH = /^\/redis\/s\/([a-f0-9]{48})\//;
// Bağlantı ekleme (login, login/detectDb) ve kaldırma (logout) uçları; tek
// bağlantılık oturumda gerekmez ve login keyfi bir host'a bağlanırdı.
// (signin kalır: arayüz açılışta çağırır; HTTP auth kapalıyken yalnız kısa
// ömürlü oturum jetonu üretir, kimlik doğrulamayı gateway çerezi yapar.)
const BLOCKED = /^\/(?:login|logout)(?:\/|$)/i;

export const validTicket = (ticket) => typeof ticket === 'string' && TICKET.test(ticket);

export function sessionTtlSeconds(value) {
  const seconds = Number(value || MAX_SESSION_SECONDS);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_SESSION_SECONDS, Math.floor(seconds)) : MAX_SESSION_SECONDS;
}

/** Bilet yükünü yalnız beklenen alanlarla, tek bağlantılık hedefe çevirir. */
export function redisTargetFromTicket(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  const port = Number(value?.port);
  const db = Number(value?.db ?? 0);
  if (!value || typeof value.host !== 'string' || !HOST.test(value.host)
    || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof value.password !== 'string' || !value.password
    || (value.username !== undefined && (typeof value.username !== 'string' || !value.username))
    || !Number.isInteger(db) || db < 0 || db > 15) {
    return null;
  }
  const owner = typeof value.owner === 'string' && /^[a-f0-9]{16,64}$/.test(value.owner) ? value.owner : null;
  return { host: value.host, port, username: value.username || 'default', password: value.password, db, owner };
}

export const sessionIdFromPath = (pathname) => SESSION_PATH.exec(String(pathname))?.[1] || null;

export function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

export function sameSecret(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Oturum önekinden sonraki yol bağlantı yönetimi uçlarından birine mi gidiyor? */
export function isBlockedPath(relativePath) {
  let decoded;
  try { decoded = decodeURIComponent(String(relativePath)); } catch { return true; }
  return BLOCKED.test(decoded.replace(/\/{2,}/g, '/'));
}

export function cookieRemovingHeaders(headers) {
  const copy = { ...headers };
  delete copy.cookie;
  return copy;
}

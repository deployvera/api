import crypto from "node:crypto";

/**
 * Örnek Workspace: yönetici tarafından açılan geçici ("FTP hesabı" gibi) hesaplar.
 * Kullanıcı adı + süre + devre dışı bırakma. Veri tabanı erişimi db/208 fonksiyonlarındandır;
 * bu dosya doğrulama, durum hesabı, erişim kapısı (Redis önbellekli) ve süre dolum işini taşır.
 */

export class InternalAccountError extends Error {
  constructor(code, status = 400, message = code) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/;
export const MAX_DURATION_DAYS = 365;
/** Açık bitiş tarihi için üst sınır (yaklaşık 10 yıl); süre boş bırakılırsa hesap süresizdir. */
export const MAX_EXPIRY_DAYS = 3650;
export const ACCOUNT_ROLES = ["user", "admin"];
const DAY_MS = 86_400_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeRole(value, fallback = "user") {
  if (value === undefined || value === null || value === "") return fallback;
  if (!ACCOUNT_ROLES.includes(value)) throw new InternalAccountError("INVALID_ROLE");
  return value;
}

export function normalizeUsername(value) {
  const username = String(value ?? "").trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) throw new InternalAccountError("INVALID_USERNAME");
  return username;
}

export const syntheticEmail = (username) => `${username}@users.invalid`;

function dayCount(value) {
  const days = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DURATION_DAYS) throw new InternalAccountError("INVALID_EXPIRY");
  return days;
}

function futureDate(value, now) {
  const text = String(value ?? "");
  const date = new Date(text);
  // Yalnız ISO-8601 biçimi; "12/31" gibi belirsiz metinler reddedilir.
  if (!/^\d{4}-\d{2}-\d{2}/.test(text) || Number.isNaN(date.getTime())) throw new InternalAccountError("INVALID_EXPIRY");
  if (date.getTime() <= now.getTime() || date.getTime() > now.getTime() + MAX_EXPIRY_DAYS * DAY_MS) {
    throw new InternalAccountError("INVALID_EXPIRY");
  }
  return date;
}

/** Oluşturma: durationDays ile expiresAt'ten en çok biri. Hiçbiri yoksa hesap süresizdir (null). */
export function resolveCreateExpiry({ durationDays, expiresAt } = {}, now = new Date()) {
  const hasDays = durationDays !== undefined && durationDays !== null && durationDays !== "";
  const hasDate = expiresAt !== undefined && expiresAt !== null && expiresAt !== "";
  if (hasDays && hasDate) throw new InternalAccountError("INVALID_EXPIRY");
  if (hasDate) return futureDate(expiresAt, now);
  if (hasDays) return new Date(now.getTime() + dayCount(durationDays) * DAY_MS);
  return null;
}

/**
 * PATCH gövdesi: extendDays | expiresAt (tarih ya da null = süresiz) | disabled | role'den TAM biri.
 * -> { setExpiry, expiresAt, setDisabled, disabled, setRole, role }. extendDays, süresi dolmuş hesapta "şimdiden" sayar.
 */
export function resolvePatch(body, currentExpiresAt, now = new Date()) {
  const keys = ["extendDays", "expiresAt", "disabled", "role"].filter((key) => (
    key === "expiresAt" ? body?.[key] !== undefined : body?.[key] !== undefined && body[key] !== null
  ));
  const base = { setExpiry: false, expiresAt: null, setDisabled: false, disabled: false, setRole: false, role: null };
  if (keys.length !== 1) throw new InternalAccountError("INVALID_EXPIRY", 400, "Exactly one of extendDays, expiresAt, disabled, role is required");
  if (keys[0] === "role") return { ...base, setRole: true, role: normalizeRole(body.role) };
  if (keys[0] === "disabled") {
    if (typeof body.disabled !== "boolean") throw new InternalAccountError("INVALID_EXPIRY", 400, "disabled must be boolean");
    return { ...base, setDisabled: true, disabled: body.disabled };
  }
  if (keys[0] === "expiresAt") {
    if (body.expiresAt === null || body.expiresAt === "") return { ...base, setExpiry: true };
    return { ...base, setExpiry: true, expiresAt: futureDate(body.expiresAt, now) };
  }
  const days = dayCount(body.extendDays);
  const current = currentExpiresAt ? new Date(currentExpiresAt).getTime() : 0;
  const start = Math.max(Number.isFinite(current) ? current : 0, now.getTime());
  return { ...base, setExpiry: true, expiresAt: new Date(start + days * DAY_MS) };
}

const PASSWORD_ALPHABET = {
  upper: "ABCDEFGHJKLMNPQRSTUVWXYZ",
  lower: "abcdefghijkmnpqrstuvwxyz",
  digit: "23456789",
  symbol: "-_.!#",
};

/** 16 karakter; her sınıftan en az biri; kriptografik rastgele. */
export function generateTemporaryPassword(length = 16) {
  const all = Object.values(PASSWORD_ALPHABET).join("");
  const chars = Object.values(PASSWORD_ALPHABET).map((set) => set[crypto.randomInt(set.length)]);
  while (chars.length < length) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export function accountStatus({ expiresAt, disabled }, now = new Date()) {
  if (disabled) return "DISABLED";
  if (expiresAt && new Date(expiresAt).getTime() <= now.getTime()) return "EXPIRED";
  return "ACTIVE";
}

const iso = (value) => (value ? new Date(value).toISOString() : null);

export function serializeAccount(row, now = new Date()) {
  const expiresAt = iso(row.account_expires_at);
  return {
    id: row.id,
    username: row.username ?? null,
    email: row.email,
    name: row.name ?? null,
    role: row.role === "admin" ? "admin" : "user",
    passwordPending: Boolean(row.must_change_password),
    expiresAt,
    status: accountStatus({ expiresAt, disabled: Boolean(row.account_disabled) }, now),
    createdAt: iso(row.created_at),
    lastLoginAt: iso(row.last_login_at),
    projectCount: Number(row.project_count) || 0,
  };
}

/** Yönlendirilemeyen sentetik adresin alıcıya gösterilmemesi: panel e-postayı olduğu gibi listeler. */
export function makeInternalAccountService({ sql, hashPassword, afterAccessChange = async () => {}, now = () => new Date() }) {
  const one = async (id) => {
    const [row] = await sql`SELECT * FROM admin_internal_account_row(${id}::uuid)`;
    return row ?? null;
  };
  const notFound = () => new InternalAccountError("ACCOUNT_NOT_FOUND", 404);

  return {
    async list() {
      const rows = await sql`SELECT * FROM admin_internal_account_row(NULL::uuid)`;
      const at = now();
      return rows.map((row) => serializeAccount(row, at));
    },

    async create(adminId, body = {}) {
      const username = normalizeUsername(body.username);
      const name = String(body.name ?? "").trim();
      if (name.length < 1 || name.length > 100) throw new InternalAccountError("INVALID_NAME");
      let email = String(body.email ?? "").trim().toLowerCase();
      if (!email) email = syntheticEmail(username);
      else if (!EMAIL_PATTERN.test(email) || email.length > 254 || email.endsWith(".invalid")) throw new InternalAccountError("INVALID_EMAIL");
      const at = now();
      const expiresAt = resolveCreateExpiry(body, at);
      const role = normalizeRole(body.role);
      const temporaryPassword = generateTemporaryPassword();
      // Kullanıcı adı çakışması, e-posta çakışmasından önce ve kesin olarak bildirilir.
      const [existing] = await sql`SELECT auth_email_for_username(${username}) AS email`;
      if (existing?.email) throw new InternalAccountError("USERNAME_TAKEN", 409);
      let id;
      try {
        [{ admin_create_internal_account: id }] = await sql`
          SELECT admin_create_internal_account(
            ${adminId}::uuid, ${username}, ${name}, ${email}, ${await hashPassword(temporaryPassword)}, ${expiresAt}, ${role}
          )`;
      } catch (error) {
        if (error?.code === "23505") {
          const target = `${error.constraint_name ?? ""}${error.detail ?? ""}`;
          throw new InternalAccountError(/username/i.test(target) ? "USERNAME_TAKEN" : "EMAIL_TAKEN", 409);
        }
        throw error;
      }
      return { account: serializeAccount(await one(id), now()), temporaryPassword };
    },

    async update(id, body = {}, { actorId = null } = {}) {
      // Yönetici kendi hesabını (rol, devre dışı, süre) bu uçtan değiştiremez: kendini kilitleyemez.
      if (actorId && actorId === id) throw new InternalAccountError("SELF_CHANGE_FORBIDDEN", 409);
      const current = await one(id);
      if (!current) throw notFound();
      const patch = resolvePatch(body, current.account_expires_at, now());
      const [{ admin_update_internal_account: changed }] = await sql`
        SELECT admin_update_internal_account(
          ${id}::uuid, ${patch.setExpiry}, ${patch.expiresAt}, ${patch.setDisabled}, ${patch.disabled},
          ${patch.setRole}, ${patch.role}
        )`;
      if (!changed) throw notFound();
      // Rol jetonun içinde taşınır: rol değişince oturumlar da düşer.
      await afterAccessChange(id, { revokeSessions: (patch.setDisabled && patch.disabled) || patch.setRole });
      return { account: serializeAccount(await one(id), now()), patch, previous: serializeAccount(current, now()) };
    },

    async resetPassword(id, { actorId = null } = {}) {
      if (actorId && actorId === id) throw new InternalAccountError("SELF_CHANGE_FORBIDDEN", 409);
      if (!(await one(id))) throw notFound();
      const temporaryPassword = generateTemporaryPassword();
      const [{ admin_reset_internal_account_password: changed }] = await sql`
        SELECT admin_reset_internal_account_password(${id}::uuid, ${await hashPassword(temporaryPassword)})`;
      if (!changed) throw notFound();
      await afterAccessChange(id, { revokeSessions: true });
      return { temporaryPassword };
    },
  };
}

/**
 * Erişim kapısı: giriş, yenileme ve her erişim jetonu isteği için. Durum Redis'te kısa süre tutulur
 * ({e: bitiş ms | null, d: 0|1}); bitiş zamanı önbellekteki değerle karşılaştırılır, yani doğal
 * süre dolumu TTL beklemeden yakalanır. Yönetici değişiklikleri `invalidate` ile önbelleği hemen siler.
 * Veri tabanı okunamazsa hata fırlatılır (çağıran kapalı başarısız olur).
 */
export function makeAccessGate({ sql, redis, ttlSeconds = 30, now = () => Date.now() }) {
  const key = (userId) => `internal:acct-access:${userId}`;
  const reason = (state) => {
    if (state.d) return "ACCOUNT_DISABLED";
    if (state.e !== null && state.e <= now()) return "ACCOUNT_EXPIRED";
    return null;
  };
  return {
    async blockedReason(userId) {
      if (!userId) return null;
      let state = null;
      try {
        const cached = await redis?.get(key(userId));
        if (cached) state = JSON.parse(cached);
      } catch { state = null; }
      if (!state) {
        const [row] = await sql`SELECT * FROM auth_account_access(${userId}::uuid)`;
        state = {
          e: row?.account_expires_at ? new Date(row.account_expires_at).getTime() : null,
          d: row?.account_disabled ? 1 : 0,
        };
        try { await redis?.set(key(userId), JSON.stringify(state), { EX: ttlSeconds }); } catch { /* önbellek isteğe bağlı */ }
      }
      return reason(state);
    },
    async invalidate(userId) {
      try { await redis?.del(key(userId)); } catch { /* sonraki TTL'de düzelir */ }
    },
  };
}

/**
 * Süre dolum işi: süresi dolmuş hesapların çalışan uygulamalarını ve veri tabanlarını durdurur.
 * Veri SİLMEZ, hizmeti askıya almaz; süre uzatılınca giriş açılır, uygulamaları kullanıcı başlatır.
 * deps: { sql, revokeAccess(userId), listServices(userId), stopDeployments(userId, serviceId),
 *         stopDatabases(userId, serviceId), stopAccountDeployments(userId), audit(adminId, action, targetId, detail), logger }
 */
/** allSettled dizisindeki reddedilenlerin sayısı; dizi değilse 0. */
export const countRejected = (outcomes) =>
  Array.isArray(outcomes) ? outcomes.filter((outcome) => outcome?.status === "rejected").length : 0;

export async function stopExpiredInternalAccounts(deps, { limit = 50 } = {}) {
  const logger = deps.logger ?? console;
  const rows = await deps.sql`SELECT * FROM admin_internal_accounts_to_stop(${limit})`;
  const result = { checked: rows.length, stopped: 0, failed: 0 };
  for (const row of rows) {
    try {
      await deps.revokeAccess(row.id);
      const services = await deps.listServices(row.id);
      let rejected = 0;
      // Yardımcılar kaynak başına allSettled sonucu döndürür; dıştaki allSettled yalnız yardımcının kendisinin
      // çökmesini yakalar. İkisi de sayılır: durdurulamayan kaynak varsa hesap işaretlenmez, sonraki turda yeniden denenir.
      const count = (settled) => {
        for (const outer of settled) {
          if (outer.status === "rejected") rejected += 1;
          else rejected += countRejected(outer.value);
        }
      };
      for (const { id: serviceId } of services) {
        count(await Promise.allSettled([deps.stopDeployments(row.id, serviceId), deps.stopDatabases(row.id, serviceId)]));
      }
      rejected += countRejected(await deps.stopAccountDeployments(row.id));
      if (rejected) throw new Error(`${rejected} kaynak durdurulamadı`);
      // Denetim kaydı işaretten ÖNCE yazılır: kayıt başarısız olursa hesap işaretlenmez ve sonraki turda
      // yeniden denenir (en kötü durumda kayıt iki kez yazılır, hiç kaybolmaz).
      if (row.created_by_admin_id) {
        await deps.audit(row.created_by_admin_id, "INTERNAL_ACCOUNT_EXPIRED_STOP", row.id, {
          username: row.username, expiredAt: iso(row.account_expires_at), serviceIds: services.map((s) => s.id),
        });
      } else {
        logger.warn(`[internal-accounts] ${row.id} süresi doldu, uygulamalar durduruldu (denetim sahibi yok)`);
      }
      await deps.sql`SELECT admin_mark_internal_account_stopped(${row.id}::uuid)`;
      result.stopped += 1;
    } catch (error) {
      result.failed += 1;
      logger.warn(`[internal-accounts] süresi dolan hesap durdurulamadı (${row.id}): ${error?.message ?? error}`);
    }
  }
  return result;
}

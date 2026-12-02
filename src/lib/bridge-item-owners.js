/**
 * Örnek Workspace: pm2 süreçlerinin / Windows servislerinin kullanıcılara sahiplendirilmesi.
 * Yönetici atar (bridge_item_owners, 213); sahip yalnız kendi öğelerini görür ve yönetir.
 * Sahiplik sunucuda denetlenir: sahibi olmayan kullanıcı için öğe "yok" sayılır (404). Veritabanı ve köprü enjekte edilir.
 */
import {
  Pm2ProxyError, listPm2Hosts, listPm2Processes, controlPm2Process, readPm2Logs,
  resolveHost, validateKind, validateProcessName, validateAction,
} from "./pm2-proxy.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ownerLabel = (row) => (row ? { id: row.user_id, name: row.user_name ?? null, email: row.user_email ?? null } : null);

/** Bu kullanıcıya gösterilecek durum: köprü yanıtından yalnız gösterilebilir alanlar. */
function liveFields(item) {
  if (!item) return { status: "unknown" };
  return {
    status: String(item.status ?? "unknown"),
    displayName: item.displayName ?? null,
    cpu: item.cpu ?? null,
    memoryBytes: item.memoryBytes ?? null,
    uptimeMs: item.uptimeMs ?? null,
    restarts: item.restarts ?? null,
  };
}

export function makeBridgeItemOwners({ sql, withUser, pm2 = {} }) {
  const api = {
    listHosts: pm2.listHosts ?? listPm2Hosts,
    list: pm2.list ?? listPm2Processes,
    control: pm2.control ?? controlPm2Process,
    logs: pm2.logs ?? readPm2Logs,
    resolveHost: pm2.resolveHost ?? resolveHost,
  };

  /** host + kind + ad biçimini doğrular (köprüye ya da veritabanına gitmeden). */
  function shape({ host, kind, name }) {
    if (host === undefined || host === null || host === "") throw new Pm2ProxyError("PM2_INVALID_HOST", 400);
    if (kind === undefined || kind === null || kind === "") throw new Pm2ProxyError("PM2_INVALID_KIND", 400);
    const resolved = api.resolveHost(host);
    const safeKind = validateKind(kind);
    return { host: resolved, kind: safeKind, name: validateProcessName(name, safeKind) };
  }

  async function assertKindSupported(host, kind) {
    const hosts = await api.listHosts();
    const found = hosts.find((item) => item.id === host.id);
    if (!found?.reachable) throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
    if (!found.kinds.includes(kind)) throw new Pm2ProxyError("PM2_INVALID_KIND", 400);
  }

  async function assertActiveUser(userId) {
    if (!UUID.test(String(userId ?? ""))) throw new Pm2ProxyError("USER_NOT_ACTIVE", 400);
    const [row] = await sql`SELECT auth_user_role(${userId}::uuid) AS role`;
    if (!row?.role) throw new Pm2ProxyError("USER_NOT_ACTIVE", 400);
  }

  async function ownedItem(userId, { host, kind, name }) {
    const rows = await withUser(userId, (tx) => tx`
      SELECT host_id, kind, name FROM bridge_item_owners
      WHERE host_id = ${host.id} AND kind = ${kind} AND name = ${name} AND user_id = ${userId}
    `);
    if (!rows.length) throw new Pm2ProxyError("HOST_SERVICE_NOT_FOUND", 404);
  }

  return {
    /** Yönetici listesi: köprü öğeleri + sahip bilgisi. */
    async adminList(hostId) {
      const host = api.resolveHost(hostId);
      const [processes, owners] = await Promise.all([
        api.list({ host: host.id }),
        sql`SELECT * FROM admin_list_bridge_item_owners(${host.id})`,
      ]);
      const byKey = new Map(owners.map((row) => [`${row.kind}:${row.name}`, ownerLabel(row)]));
      return { host: host.id, processes: processes.map((item) => ({ ...item, owner: byKey.get(`${item.kind}:${item.name}`) ?? null })) };
    },

    /** Tek öğe: userId null ise sahibi temizler. */
    async assign({ host: hostId, kind, name, userId, adminId }) {
      const { host, kind: safeKind, name: safeName } = shape({ host: hostId, kind, name });
      if (userId === null) {
        await sql`SELECT admin_set_bridge_item_owner(${host.id}, ${safeKind}, ${safeName}, ${null}::uuid, ${adminId}::uuid)`;
        return { host: host.id, kind: safeKind, name: safeName, owner: null };
      }
      await assertActiveUser(userId);
      await assertKindSupported(host, safeKind);
      const items = await api.list({ host: host.id });
      if (!items.some((item) => item.kind === safeKind && item.name === safeName)) throw new Pm2ProxyError("PM2_PROCESS_NOT_FOUND", 404);
      await sql`SELECT admin_set_bridge_item_owner(${host.id}, ${safeKind}, ${safeName}, ${userId}::uuid, ${adminId}::uuid)`;
      return { host: host.id, kind: safeKind, name: safeName, owner: { id: userId } };
    },

    /** Köprünün o anki listesindeki tüm `kind` öğelerini tek kullanıcıya atar. */
    async assignAll({ host: hostId, kind, userId, adminId }) {
      if (hostId === undefined || hostId === null || hostId === "") throw new Pm2ProxyError("PM2_INVALID_HOST", 400);
      if (kind === undefined || kind === null || kind === "") throw new Pm2ProxyError("PM2_INVALID_KIND", 400);
      const host = api.resolveHost(hostId);
      const safeKind = validateKind(kind);
      await assertActiveUser(userId);
      await assertKindSupported(host, safeKind);
      const names = (await api.list({ host: host.id })).filter((item) => item.kind === safeKind).map((item) => item.name);
      if (!names.length) return { host: host.id, kind: safeKind, count: 0, names: [] };
      const [row] = await sql`SELECT admin_bulk_set_bridge_item_owners(${host.id}, ${safeKind}, ${sql.array(names)}, ${userId}::uuid, ${adminId}::uuid) AS count`;
      return { host: host.id, kind: safeKind, count: Number(row?.count ?? names.length), names };
    },

    /** Kullanıcının kendi öğeleri + canlı durum. Ulaşılamayan makine: durum "unknown" (hata değil). */
    async userList(userId) {
      const rows = await withUser(userId, (tx) => tx`
        SELECT host_id, kind, name FROM bridge_item_owners WHERE user_id = ${userId} ORDER BY host_id, kind, name
      `);
      if (!rows.length) return { hosts: [] };
      let configured = [];
      try { configured = await api.listHosts(); } catch { configured = []; }
      const hostIds = [...new Set(rows.map((row) => row.host_id))];
      const live = new Map();
      await Promise.all(hostIds.map(async (id) => {
        try { live.set(id, await api.list({ host: id })); } catch { live.set(id, null); }
      }));
      return {
        hosts: hostIds.map((id) => {
          const list = live.get(id);
          const known = configured.find((host) => host.id === id);
          return {
            id,
            name: known?.name ?? id,
            reachable: Array.isArray(list),
            items: rows.filter((row) => row.host_id === id).map((row) => ({
              kind: row.kind,
              name: row.name,
              ...liveFields(Array.isArray(list) ? list.find((item) => item.kind === row.kind && item.name === row.name) : null),
            })),
          };
        }),
      };
    },

    async userAction(userId, { host: hostId, kind, name, action }) {
      const target = shape({ host: hostId, kind, name });
      validateAction(action, target.kind);
      await ownedItem(userId, target);
      return api.control(target.name, action, { host: target.host.id, kind: target.kind });
    },

    async userLogs(userId, { host: hostId, kind, name, lines }) {
      const target = shape({ host: hostId, kind, name });
      await ownedItem(userId, target);
      return api.logs(target.name, lines, { host: target.host.id, kind: target.kind });
    },
  };
}

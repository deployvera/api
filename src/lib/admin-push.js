import sql from "../config/db.js";
import { withUser } from "./db-context.js";

export const validPushToken = (token) => typeof token === "string" && /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,200}\]$/.test(token);
const departmentLabel = { TECHNICAL: "Teknik", SALES: "Satış", BILLING: "Faturalandırma" };
const clip = (value, max = 60) => {
  const text = String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
// Başlık ve özet yalnızca konu, kategori, proje adı ve talep numarası içerir; mesaj gövdesi ve e-posta asla girmez.
function pushCopy(kind, detail) {
  const ticket = detail?.number ? `Talep #${detail.number}` : "Destek talebi";
  const category = departmentLabel[detail?.department] || "Destek";
  const subject = clip(detail?.subject, 80);
  const name = clip(detail?.name, 80) || "Proje";
  return {
    CUSTOMER_CREATED: ["Yeni kullanıcı kaydı", "Yeni bir müşteri hesabı oluşturuldu."],
    TICKET_CREATED: ["Yeni destek talebi", `${ticket} · ${category}${subject ? `: ${subject}` : ""}`],
    TICKET_REPLY: ["Destek talebine yanıt", `${ticket} · ${category}${subject ? `: ${subject}` : ""}`],
    DEPLOYMENT_LIVE: ["Yeni yayın", `${name} yayınlandı.`],
    DEPLOYMENT_FAILED: ["Dağıtım başarısız", `${name} dağıtımı başarısız oldu.`],
    TEST: ["AdminVera bildirimleri hazır", "Bu telefon sunucudan gönderilen test bildirimini aldı."],
  }[kind];
}
const channelByKind = { CUSTOMER_CREATED: "customers", TICKET_CREATED: "support", TICKET_REPLY: "support", DEPLOYMENT_LIVE: "deployments", DEPLOYMENT_FAILED: "deployments", TEST: "support" };
const resourceByKind = { CUSTOMER_CREATED: "users", TICKET_CREATED: "tickets", TICKET_REPLY: "tickets", DEPLOYMENT_LIVE: "deployments", DEPLOYMENT_FAILED: "deployments" };

export async function pushMessage(tx, event, token) {
  const [row] = event.target_id && event.kind !== "TEST"
    ? await tx`SELECT admin_push_event_detail(${event.kind}, ${event.target_id}) AS detail`
    : [{ detail: null }];
  const [title, body] = pushCopy(event.kind, row?.detail);
  const resource = resourceByKind[event.kind];
  return { to: token, title, body, sound: "default", priority: "high", channelId: channelByKind[event.kind],
    data: { eventId: event.id, path: resource && event.target_id ? `/resource/${resource}/${event.target_id}` : "/alerts" } };
}

export async function registerPush(deviceId, token) {
  if (token !== null && !validPushToken(token)) return false;
  await sql.begin(async (tx) => {
    if (token) await tx`UPDATE admin_mobile_devices SET push_token = NULL WHERE push_token = ${token} AND id <> ${deviceId}`;
    await tx`UPDATE admin_mobile_devices SET push_token = ${token}, push_registered_at = now() WHERE id = ${deviceId} AND revoked_at IS NULL`;
  });
  return true;
}
export async function pushStatus(deviceId) {
  const [device] = await sql`SELECT push_token IS NOT NULL AS enabled, push_registered_at FROM admin_mobile_devices WHERE id = ${deviceId}`;
  const [latest] = await sql`SELECT status, last_error, created_at FROM admin_mobile_push_queue WHERE device_id = ${deviceId} ORDER BY created_at DESC LIMIT 1`;
  return { ...device, latest: latest || null };
}
export async function enqueueTest(deviceId) {
  await sql`INSERT INTO admin_mobile_push_queue(device_id, kind) SELECT id, 'TEST' FROM admin_mobile_devices WHERE id = ${deviceId} AND revoked_at IS NULL AND push_token IS NOT NULL`;
}

async function expoRequest(endpoint, body) {
  const response = await fetch(`https://exp.host/--/api/v2/push/${endpoint}`, {
    method: "POST", signal: AbortSignal.timeout(12_000),
    headers: { "Content-Type": "application/json", ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`PUSH_HTTP_${response.status}`);
  return response.json();
}

export async function deliverPushQueue() {
  // Row locks keep multiple API replicas from sending the same queued event.
  await sql.begin(async (tx) => {
    const events = await tx`SELECT q.*, d.admin_id, d.push_token, d.revoked_at FROM admin_mobile_push_queue q
      JOIN admin_mobile_devices d ON d.id = q.device_id
      WHERE q.status IN ('QUEUED','ACCEPTED') AND q.next_attempt_at <= now()
      ORDER BY q.created_at LIMIT 10 FOR UPDATE OF q SKIP LOCKED`;
    for (const event of events) {
      const [admin] = await withUser(event.admin_id, (ctx) => ctx`SELECT role, status FROM users WHERE id = ${event.admin_id}`);
      if (event.revoked_at || !event.push_token || admin?.role !== "admin" || admin.status !== "ACTIVE") {
        await tx`UPDATE admin_mobile_push_queue SET status = 'CANCELLED' WHERE id = ${event.id}`;
        continue;
      }
      try {
        const receipt = event.status === "ACCEPTED";
        const response = await expoRequest(receipt ? "getReceipts" : "send", receipt ? { ids: [event.receipt_id] } : await pushMessage(tx, event, event.push_token));
        const result = receipt ? response.data?.[event.receipt_id] : response.data;
        if (!result && receipt && Date.now() - new Date(event.created_at).getTime() < 24 * 60 * 60_000) {
          await tx`UPDATE admin_mobile_push_queue SET next_attempt_at = now() + interval '15 minutes' WHERE id = ${event.id}`;
          continue;
        }
        if (result?.status !== "ok") {
          const code = result?.details?.error || "PUSH_REJECTED";
          if (code === "DeviceNotRegistered") await tx`UPDATE admin_mobile_devices SET push_token = NULL WHERE id = ${event.device_id} AND push_token = ${event.push_token}`;
          throw new Error(code);
        }
        if (!receipt && !result.id) throw new Error("PUSH_RECEIPT_MISSING");
        await tx`UPDATE admin_mobile_push_queue SET status = ${receipt ? "DELIVERED" : "ACCEPTED"},
          receipt_id = ${result.id || event.receipt_id}, last_error = NULL, attempts = attempts + 1,
          next_attempt_at = now() + interval '15 minutes' WHERE id = ${event.id}`;
      } catch (error) {
        const code = /^[A-Za-z0-9_]+$/.test(error.message) ? error.message.slice(0, 80) : "PUSH_NETWORK_ERROR";
        const permanent = ["DeviceNotRegistered", "InvalidCredentials", "MismatchSenderId", "MessageTooBig"].includes(code) || event.attempts >= 5;
        await tx`UPDATE admin_mobile_push_queue SET status = ${permanent ? "FAILED" : event.status},
          attempts = attempts + 1, last_error = ${code}, next_attempt_at = now() + interval '2 minutes' WHERE id = ${event.id}`;
      }
    }
    await tx`DELETE FROM admin_mobile_push_queue WHERE created_at < now() - interval '30 days' AND status NOT IN ('QUEUED','ACCEPTED')`;
  });
}
export function scheduleAdminPush() {
  if (process.env.ADMIN_PUSH_ENABLED === "false") return;
  let running = false;
  const run = async () => { if (running) return; running = true;
    try { await deliverPushQueue(); } catch { console.error("[admin-push] queue unavailable"); } finally { running = false; } };
  void run();
  // Kuyruk sahibin telefonuna giden bildirimleri taşır; 30 sn gecikme yeterli ve boştayken DB'yi 3 kat az yorar.
  const intervalMs = Math.max(10_000, Number(process.env.ADMIN_PUSH_INTERVAL_MS) || 30_000);
  setInterval(() => void run(), intervalMs).unref();
}

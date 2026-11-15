// Genel IP üzerinde ayrılmış TCP/UDP port yuvası (migration 127).
// Port seçimi, kota ve sahiplik SQL fonksiyonlarındadır; burası yalnız giriş
// doğrulaması, operasyon kilidi ve hata eşlemesi yapar. Trafiği host
// uzlaştırıcısı DNAT ile konteynere iletir; konteyner istemcinin gerçek IP'sini
// bağlantının kaynak adresinde görür (header gerekmez).

export const PUBLIC_PORT_PROTOCOLS = Object.freeze(["TCP", "UDP", "TCP_UDP"]);

/**
 * Özellik bayrağı (varsayılan kapalı). Müşteri trafiği HTTPS üzerinden gelir;
 * doğrudan port erişimi yalnız açıkça etkinleştirilirse verilir. Kapalıyken
 * yeni yuva alınamaz; mevcut yuva görüntülenir ve bırakılabilir.
 */
export function publicPortsEnabled(env = process.env) {
  return String(env.PUBLIC_PORTS_ENABLED || "").toLowerCase() === "true";
}

const SQL_ERRORS = Object.freeze({
  PUBLIC_PORT_TARGET_INVALID: ["PUBLIC_PORT_TARGET_INVALID", "Hedef port 1-65535 arasında olmalı"],
  PUBLIC_PORT_PROTOCOL_INVALID: ["PUBLIC_PORT_PROTOCOL_INVALID", "Protokol TCP, UDP veya TCP_UDP olmalı"],
  PUBLIC_PORT_FIELDS_INVALID: ["PUBLIC_PORT_FIELDS_INVALID", "Yalnız targetPort ve protocol alanları gönderilebilir"],
  PUBLIC_PORT_NOT_FOUND: ["DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı"],
  PUBLIC_PORT_UNSUPPORTED: ["PUBLIC_PORT_UNSUPPORTED", "Bu kaynak türüne (Compose dahil) port yuvası verilemiyor"],
  PUBLIC_PORT_PRIVATE: ["PUBLIC_PORT_PRIVATE", "Özel erişimli uygulamaya port yuvası verilemez; önce internete açın"],
  PUBLIC_PORT_SERVICE_INACTIVE: ["SERVICE_SUSPENDED", "Hizmet etkin değil"],
  PUBLIC_PORT_QUOTA: ["PUBLIC_PORT_QUOTA", "Hesap başına en fazla 10 port yuvası alınabilir"],
  PUBLIC_PORT_UNAVAILABLE: ["PUBLIC_PORT_UNAVAILABLE", "Doğrudan port erişimi kullanıma açık değil"],
  PUBLIC_PORT_POOL_EXHAUSTED: ["PUBLIC_PORT_POOL_EXHAUSTED", "Şu anda boş port yuvası yok; lütfen destek ile görüşün"],
});

/** İstek gövdesini doğrular; yalnız iki alan kabul edilir. */
export function parsePublicPortInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "PUBLIC_PORT_TARGET_INVALID" };
  const extra = Object.keys(body).filter(key => !["targetPort", "protocol"].includes(key));
  if (extra.length) return { error: "PUBLIC_PORT_FIELDS_INVALID" };
  const targetPort = typeof body.targetPort === "string" && /^\d{1,5}$/.test(body.targetPort)
    ? Number(body.targetPort) : body.targetPort;
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) return { error: "PUBLIC_PORT_TARGET_INVALID" };
  const protocol = body.protocol === undefined ? "TCP" : body.protocol;
  if (!PUBLIC_PORT_PROTOCOLS.includes(protocol)) return { error: "PUBLIC_PORT_PROTOCOL_INVALID" };
  return { targetPort, protocol };
}

/** Panelde gösterilecek bağlantı bilgisi. Host yapılandırılmadıysa yalnız port döner. */
export function publicPortView(row, host = process.env.PUBLIC_PORT_HOST) {
  if (!row) return null;
  const cleanHost = typeof host === "string" && /^[a-z0-9.-]{1,253}$/i.test(host.trim()) ? host.trim().toLowerCase() : null;
  return {
    publicPort: Number(row.public_port),
    targetPort: Number(row.target_port),
    protocol: row.protocol,
    host: cleanHost,
    address: cleanHost ? `${cleanHost}:${Number(row.public_port)}` : null,
  };
}

export function makePublicPorts({ findDeployment, assertOperable, withUser, DeployError, enabled = publicPortsEnabled }) {
  const fail = code => {
    const [mapped, message] = SQL_ERRORS[code] || [code, "Port yuvası isteği geçersiz"];
    return new DeployError(mapped, message);
  };
  const sqlFailure = error => {
    const code = String(error?.message || "");
    return SQL_ERRORS[code] ? fail(code) : error;
  };
  const requireDeployment = async (userId, deploymentId) => {
    const deployment = await findDeployment(userId, deploymentId);
    if (!deployment) throw fail("PUBLIC_PORT_NOT_FOUND");
    if (String(deployment.coolify_resource_kind || "APPLICATION") !== "APPLICATION") throw fail("PUBLIC_PORT_UNSUPPORTED");
    return deployment;
  };
  const requireAssignable = deployment => {
    if (deployment.build_pack === "dockercompose") throw fail("PUBLIC_PORT_UNSUPPORTED");
    if ((deployment.exposure ?? "PUBLIC") !== "PUBLIC") throw fail("PUBLIC_PORT_PRIVATE");
    return deployment;
  };

  return {
    async get(userId, deploymentId) {
      await requireDeployment(userId, deploymentId);
      const rows = await withUser(userId, tx => tx`
        SELECT public_port, target_port, protocol FROM public_port_allocations WHERE deployment_id = ${deploymentId}`);
      return publicPortView(rows[0]);
    },
    available() { return enabled(); },
    async assign(userId, deploymentId, body) {
      if (!enabled()) throw fail("PUBLIC_PORT_UNAVAILABLE");
      const input = parsePublicPortInput(body);
      if (input.error) throw fail(input.error);
      const deployment = await requireDeployment(userId, deploymentId);
      requireAssignable(deployment);
      assertOperable(deployment);
      try {
        const rows = await withUser(userId, tx => tx`
          SELECT * FROM public_port_assign(${deploymentId}::uuid, ${input.targetPort}::integer, ${input.protocol}::text)`);
        return publicPortView(rows[0]);
      } catch (error) { throw sqlFailure(error); }
    },
    // Askıdaki hizmette de bırakmaya izin verilir; yalnız sahiplik denetlenir.
    async release(userId, deploymentId) {
      await requireDeployment(userId, deploymentId);
      try {
        const rows = await withUser(userId, tx => tx`SELECT public_port_release(${deploymentId}::uuid) AS released`);
        return rows[0]?.released === true;
      } catch (error) { throw sqlFailure(error); }
    },
  };
}

// Şeffaf web istemci IP'si (migration 128): dağıtım başına client_ip_mode.
// HEADER (varsayılan) bugünkü yol; TRANSPARENT'ta host uzlaştırıcısı Traefik'i
// bu uygulama için şeffaf proxy'ye çevirir ve konteyner istemci IP'sini
// bağlantının kaynak adresinde görür. Yetki ve uygunluk SQL fonksiyonundadır;
// burası giriş doğrulaması, özellik bayrağı ve hata eşlemesi yapar.

export const CLIENT_IP_MODES = Object.freeze(["HEADER", "TRANSPARENT"]);

const ERRORS = Object.freeze({
  CLIENT_IP_MODE_INVALID: ["CLIENT_IP_MODE_INVALID", "Mod HEADER veya TRANSPARENT olmalı"],
  CLIENT_IP_MODE_FIELDS_INVALID: ["CLIENT_IP_MODE_FIELDS_INVALID", "Yalnız mode alanı gönderilebilir"],
  CLIENT_IP_MODE_NOT_FOUND: ["DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı"],
  CLIENT_IP_MODE_UNSUPPORTED: ["CLIENT_IP_MODE_UNSUPPORTED", "Bu kaynak türünde (Compose dahil) şeffaf istemci IP'si kullanılamıyor"],
  CLIENT_IP_MODE_PRIVATE: ["CLIENT_IP_MODE_PRIVATE", "Özel erişimli uygulamada şeffaf istemci IP'si kullanılamaz"],
  CLIENT_IP_MODE_SERVICE_INACTIVE: ["SERVICE_SUSPENDED", "Hizmet etkin değil"],
  CLIENT_IP_MODE_UNAVAILABLE: ["CLIENT_IP_MODE_UNAVAILABLE", "Şeffaf istemci IP'si henüz kullanıma açılmadı"],
});

/** Özellik bayrağı: kapalıyken yalnız HEADER'a dönüş kabul edilir. */
export function transparentClientIpEnabled(env = process.env) {
  return String(env.CLIENT_IP_TRANSPARENT_ENABLED || "").toLowerCase() === "true";
}

export function parseClientIpModeInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "CLIENT_IP_MODE_INVALID" };
  if (Object.keys(body).some(key => key !== "mode")) return { error: "CLIENT_IP_MODE_FIELDS_INVALID" };
  if (!CLIENT_IP_MODES.includes(body.mode)) return { error: "CLIENT_IP_MODE_INVALID" };
  return { mode: body.mode };
}

export function makeClientIpMode({ findDeployment, assertOperable, withUser, applyMode, DeployError, enabled = transparentClientIpEnabled }) {
  const fail = code => {
    const [mapped, message] = ERRORS[code] || [code, "İstemci IP modu isteği geçersiz"];
    return new DeployError(mapped, message);
  };
  const sqlFailure = error => {
    const code = String(error?.message || "");
    return ERRORS[code] ? fail(code) : error;
  };
  const requireDeployment = async (userId, deploymentId) => {
    const deployment = await findDeployment(userId, deploymentId);
    if (!deployment) throw fail("CLIENT_IP_MODE_NOT_FOUND");
    return deployment;
  };
  const supported = deployment =>
    String(deployment.coolify_resource_kind || "APPLICATION") === "APPLICATION" && deployment.build_pack !== "dockercompose";
  const view = (deployment, mode) => ({
    mode,
    available: enabled() && supported(deployment) && (deployment.exposure ?? "PUBLIC") === "PUBLIC",
  });

  return {
    async get(userId, deploymentId) {
      const deployment = await requireDeployment(userId, deploymentId);
      return view(deployment, deployment.client_ip_mode || "HEADER");
    },
    async set(userId, deploymentId, body) {
      const input = parseClientIpModeInput(body);
      if (input.error) throw fail(input.error);
      if (input.mode === "TRANSPARENT" && !enabled()) throw fail("CLIENT_IP_MODE_UNAVAILABLE");
      const deployment = await requireDeployment(userId, deploymentId);
      if (input.mode === "TRANSPARENT") {
        if (!supported(deployment)) throw fail("CLIENT_IP_MODE_UNSUPPORTED");
        if ((deployment.exposure ?? "PUBLIC") !== "PUBLIC") throw fail("CLIENT_IP_MODE_PRIVATE");
        assertOperable(deployment);
      }
      try {
        // applyMode işlem içinde: motor reddederse veritabanı kaydı da geri alınır.
        const rows = await withUser(userId, async tx => {
          const updated = await tx`
          SELECT deployment_client_ip_mode_set(${deploymentId}::uuid, ${input.mode}::text) AS mode`;
          await applyMode(deployment, input.mode);
          return updated;
        });
        return view(deployment, rows[0]?.mode || input.mode);
      } catch (error) { throw sqlFailure(error); }
    },
  };
}

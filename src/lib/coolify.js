import dotenv from "dotenv";

dotenv.config();

/**
 * Coolify API istemcisi.
 *
 * Coolify dağıtım motoru: depoyu klonlar, imajı derler, konteyneri ayağa
 * yapacağını söyler ve sonucu kendi veritabanında izler.
 *
 * Coolify'ın kendi portu DIŞARI AÇILMAMALI: tam yetkili bir yönetim
 * arayüzü. Ona ulaşan tek şey bu dosya olmalı.
 *
 * Uç noktalar Coolify 4.x /api/v1 şemasına göre (openapi.json).
 */

const BASE_URL = (process.env.COOLIFY_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.COOLIFY_TOKEN || "";

/** Dağıtımlara verilecek otomatik adreslerin taban alan adı. */
export const BASE_DOMAIN = process.env.DEPLOY_BASE_DOMAIN || "";

const SERVER_UUID = process.env.COOLIFY_SERVER_UUID || "";

/** Coolify projelerinde kullanılacak ortam adı. */
const ENVIRONMENT = process.env.COOLIFY_ENVIRONMENT || "production";

export const isConfigured = () => Boolean(BASE_URL && TOKEN && SERVER_UUID);

export class CoolifyError extends Error {
    super(message);
    this.name = "CoolifyError";
    this.status = status;
    this.body = body;
  }
}

  if (!isConfigured()) {
    throw new CoolifyError(0, "Coolify yapılandırılmamış (COOLIFY_URL / COOLIFY_TOKEN / COOLIFY_SERVER_UUID)");
  }

  const url = new URL(`${BASE_URL}/api/v1${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }

  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new CoolifyError(0, `Coolify'a ulaşılamadı: ${error.message}`);
  }
  let payload;
  try {
  }

  }

}

// ------------------------------------------------------------- projeler ---

export function createProject(name, description = null) {
  return request("/projects", { method: "POST", body: { name, description } });
}

export function deleteProject(uuid) {
  return request(`/projects/${uuid}`, { method: "DELETE" });
}

// ---------------------------------------------------------- uygulamalar ---

/**
 * Docker bellek limiti Coolify'a metin olarak gidiyor ("2048M").
 * CPU limiti de metin ("2" ya da "1.5").
 */
const memoryLimit = (megabytes) => (megabytes ? `${megabytes}M` : undefined);
const cpuLimit = (cpus) => (cpus ? String(Number(cpus)) : undefined);

/**
 * Herkese açık bir git deposundan uygulama oluşturur.
 *
 * `instant_deploy` false: kaydı önce kendi veritabanımıza yazıp sonra
 * tetikliyoruz. Aksi halde derleme başlar ama bizde karşılığı olmayabilir
 * ve ortada sahipsiz bir konteyner kalır.
 */
  projectUuid,
  name,
  repoUrl,
  branch = "main",
  port = 3000,
  domain,
  cpus,
  memoryMb,
}) {
    method: "POST",
    body: {
      project_uuid: projectUuid,
      environment_name: ENVIRONMENT,
      git_repository: repoUrl,
      git_branch: branch,
      build_pack: buildPack,
      name,
      // Plan limitleri gerçekten uygulanmalı; yoksa tek müşterinin kaçak
      // süreci bütün düğümü düşürür.
      instant_deploy: false,
    },
}

export const getApplication = (uuid) => request(`/applications/${uuid}`);
export const deleteApplication = (uuid) =>





// -------------------------------------------------------- ortam değişkeni ---


export const listEnvs = (uuid) => request(`/applications/${uuid}/envs`);

export const deleteEnv = (uuid, envUuid) =>

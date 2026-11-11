/**
 * Derleme dizini ve Dockerfile yolu: depo İÇİNDE göreli yollar. Değerler
 * Coolify'ın derleme komutlarına gider; bu yüzden izin listesi dardır:
 * her parça harf/rakamla başlar (".." ve gizli dizinler dışarıda kalır),
 * yalnız `A-Za-z0-9._@+-` içerir, boşluk ve kabuk karakteri kabul edilmez.
 */
export const DEFAULT_BASE_DIRECTORY = "/";
export const DEFAULT_DOCKERFILE_LOCATION = "/Dockerfile";

const MAX_PATH_LENGTH = 200;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/;

export class SourceLocationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SourceLocationError";
    this.code = code;
  }
}

/** Boş değer `null` döner; geçerli yol parça listesi (kök için boş liste). */
function segmentsOf(value, error) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw error;
  const trimmed = value.trim();
  if (trimmed.length > MAX_PATH_LENGTH) throw error;
  const path = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  if (path === "") return [];
  const segments = path.split("/");
  if (!segments.every((segment) => SEGMENT.test(segment))) throw error;
  return segments;
}

export function normalizeBaseDirectory(input) {
  const error = new SourceLocationError(
    "BASE_DIRECTORY_INVALID",
    "Derleme dizini depo içinde göreli bir yol olmalı (örnek: apps/api); yalnız harf, rakam ve . _ @ + - kullanılabilir",
  );
  const segments = segmentsOf(input, error);
  return segments === null || segments.length === 0 ? DEFAULT_BASE_DIRECTORY : `/${segments.join("/")}`;
}

export function normalizeDockerfileLocation(input) {
  const error = new SourceLocationError(
    "DOCKERFILE_LOCATION_INVALID",
    "Dockerfile yolu derleme dizinine göre bir dosya yolu olmalı (örnek: docker/Dockerfile)",
  );
  if (input === undefined || input === null) return DEFAULT_DOCKERFILE_LOCATION;
  if (typeof input !== "string") throw error;
  const trimmed = input.trim();
  if (trimmed === "") return DEFAULT_DOCKERFILE_LOCATION;
  if (trimmed.endsWith("/")) throw error;
  const segments = segmentsOf(trimmed, error);
  if (segments.length === 0) throw error;
  return `/${segments.join("/")}`;
}

/**
 * Yalnız verilen alanlar döner. Varsayılan Dockerfile yolu, Dockerfile
 * dışındaki derleme yöntemlerinde zararsızdır; başka bir yol reddedilir.
 */
export function normalizeSourceLocation(input = {}, buildPack = "nixpacks") {
  const result = {};
  if (input.baseDirectory !== undefined && input.baseDirectory !== null) {
    result.baseDirectory = normalizeBaseDirectory(input.baseDirectory);
  }
  if (input.dockerfileLocation !== undefined && input.dockerfileLocation !== null) {
    const location = normalizeDockerfileLocation(input.dockerfileLocation);
    if (buildPack === "dockerfile") result.dockerfileLocation = location;
    else if (location !== DEFAULT_DOCKERFILE_LOCATION) {
      throw new SourceLocationError(
        "DOCKERFILE_LOCATION_UNSUPPORTED",
        "Dockerfile yolu yalnız Dockerfile derleme yönteminde kullanılabilir",
      );
    }
  }
  return result;
}

const defaultError = (code, message) => Object.assign(new Error(message), { code });

export function configuredRepositoryOrigin(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} geçerli bir URL olmalı`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash
  ) {
    throw new Error(`${name} yalnız http(s)://host[:port] biçiminde olmalı`);
  }
  return url;
}

export function internalGiteaCloneUrl(repoUrl) {
  const publicOrigin = configuredRepositoryOrigin("INTERNAL_GITEA_PUBLIC_ORIGIN");
  const cloneOrigin = configuredRepositoryOrigin("INTERNAL_GITEA_CLONE_ORIGIN");

  return new URL(`${repositoryPath}.git`, cloneOrigin).toString();
}

export function internalGiteaApiOrigin() {
  return configuredRepositoryOrigin("INTERNAL_GITEA_CLONE_ORIGIN");
}

export function repositoryCloneUrl(repoUrl) {
  return internalGiteaCloneUrl(repoUrl) || repoUrl;
}

  const value = String(input || "").trim();
  if (!value) throw errorFactory("REPO_REQUIRED", "Depo adresi gerekli");

  let url;
  try {
    url = new URL(value);
  } catch {
    throw errorFactory("REPO_INVALID", "Depo adresi geçerli bir URL değil");
  }

  if (url.username || url.password) {
    throw errorFactory("REPO_INVALID", "Depo adresinde kimlik bilgisi taşınamaz");
  }
  const hostname = url.hostname.toLowerCase();
  const internalOrigin = configuredRepositoryOrigin("INTERNAL_GITEA_PUBLIC_ORIGIN");
  const giteaOrigin = configuredRepositoryOrigin("GITEA_URL") || internalOrigin;
  const isInternalGitea = Boolean(
    (internalOrigin && url.origin === internalOrigin.origin) ||
    (giteaOrigin && url.origin === giteaOrigin.origin),
  );
  if (
    (url.protocol !== "https:" || !allowedHosts.has(hostname) || url.port)
  ) {
    throw errorFactory("REPO_HOST_FORBIDDEN", "Yalnız desteklenen Git sağlayıcıları kullanılabilir");
  }

  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (
    segments.some((segment) => !/^[a-z0-9_.-]+$/i.test(segment))
  ) {
    throw errorFactory("REPO_INVALID", "Depo adresi namespace/repository biçiminde olmalı");
  }

  const repositoryPath = segments.join("/").replace(/\.git$/i, "");
    ? `${url.origin}/${repositoryPath}`
    : `https://${hostname}/${repositoryPath}`;
}

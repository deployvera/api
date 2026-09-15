/** GitHub App kurulum + OAuth akışını başlatan, CSRF state taşıyan adres. */
export function installationAuthorizationUrl(appSlug, state) {
  if (!appSlug || !state) throw new TypeError("GitHub App slug ve state zorunludur");
  const url = new URL(`https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * Paylaşımlı hizmette (collaborator) kaynak seçimi: işlem sahibin hesabı adına yürüse de GERÇEK
 * işlemi yapan kullanıcı (actor) da depoya erişebilmelidir; aksi hâlde collaborator, sahibin özel
 * depolarını yeni dağıtıma bağlayıp derleme loglarından okuyabilir. Sahip denetimi çağıranda kalır;
 * burada yalnız actor sahipten farklıysa onun erişimi doğrulanır. Yan etkisi yoktur.
 * `providers`: { github, gitlab, gitea } — her biri assertRepositoryAccess(userId, repoUrl) sunar.
 */
export async function assertActorRepositoryAccess({ provider, ownerId, actorId, repoUrl, providers, forbid }) {
  const actor = actorId ?? ownerId;
  if (!actor || actor === ownerId) return false;
  const kind = String(provider || "PUBLIC").toUpperCase();
  const api = kind === "GITHUB" ? providers.github : kind === "GITLAB" ? providers.gitlab : kind === "GITEA" ? providers.gitea : null;
  if (!api) return false;
  await api.assertRepositoryAccess(actor, repoUrl);
  return true;
}

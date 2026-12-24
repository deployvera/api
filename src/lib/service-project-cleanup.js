/**
 * Hizmet kapatılırken ona özel Coolify projesini de kaldırır.
 *
 * Silme uçları tekrar denenebilir olmalı: önceki deneme projeyi silip HTTP
 * yanıtı kullanıcıya ulaşmadan kesildiyse ikinci denemede gelen 404 başarıdır.
 */
export async function removeServiceProject(projectUuid, deleteProject) {
  if (!projectUuid) return { deleted: false, reason: "NO_PROJECT" };

  try {
    await deleteProject(projectUuid);
    return { deleted: true, reason: null };
  } catch (error) {
    if (error?.status === 404) {
      return { deleted: false, reason: "ALREADY_MISSING" };
    }
    throw error;
  }
}

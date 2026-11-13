/**
 * Yeni dağıtımın ilk derlemesini sunucuda başlatır.
 *
 * Eskiden derlemeyi paneldeki detay sayfası (`?deploy=1`) tetikliyordu; sekme
 * kapanınca ya da istemci o sayfayı hiç açmayınca dağıtım derleme kaydı olmadan
 * sonsuza dek "Sırada" görünüyordu. Başlatma başarısız olursa dağıtım silinmez;
 * `buildStarted: false` döner ve panel detay sayfasından yeniden dener.
 */
  try {
    const started = await runDeploy(userId, deployment.id);
    return { deployment: { ...deployment, ...(started ?? {}) }, buildStarted: true };
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : null;
    logger.warn(`[deploy] ilk derleme başlatılamadı (${deployment.id}): ${code ?? error?.message ?? "bilinmeyen hata"}`);
  }
}

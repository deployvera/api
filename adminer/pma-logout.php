<?php
/**
 * phpMyAdmin LogoutURL'i: signon oturumunu (hedef + şifre) sunucuda siler ve
 * kapı/oturum çerezlerini temizler. Yeniden girmek için panelden yeni bilet
 * gerekir.
 */

declare(strict_types=1);

require_once '/opt/dbadmin/pma-gate.php';

header('Referrer-Policy: same-origin');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header("Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");

$sessionId = $_COOKIE[DV_PMA_SIGNON_SESSION] ?? null;
if (is_string($sessionId) && preg_match(DV_PMA_SESSION_ID, $sessionId)) {
    session_save_path(DV_PMA_SESSION_DIR);
    session_name(DV_PMA_SIGNON_SESSION);
    session_start();
    $_SESSION = [];
    session_destroy();
}
dv_pma_forget_cookies();

dv_pma_page(200, 'phpMyAdmin oturumu kapatıldı', 'Yeniden açmak için DeployVera panelini kullanın.');

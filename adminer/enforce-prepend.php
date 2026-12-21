<?php
require_once __DIR__ . '/origin-guard.php';
/**
 * auto_prepend_file — Adminer'ın (ve yalnızca Adminer'ın) her isteğinden
 * ÖNCE, koşulsuz çalışır. Tek görevi: bu paylaşımlı Adminer'a girecek her
 * bağlantı hedefini (host/port/kullanıcı/şifre/db) tarayıcıdan gelen
 * girdiden değil, launch.php'nin PHP oturumuna yazdığı, sunucu tarafında
 * doğrulanmış değerden zorla belirlemek.
 *
 * Neden bu kadar sert: bu Adminer TÜM müşteriler arasında PAYLAŞILIYOR.
 * Adminer'ın kendi giriş formu serbest bırakılsaydı, bir müşteri başka bir
 * müşterinin (aynı iç ağdaki) veritabanı sunucusunun adresini tahmin edip
 * doğrudan bağlanmayı deneyebilirdi — bkz. host-api DATA_ADDONS_DESIGN.md
 * "Veritabanı yönetim erişimi". Bu dosya o riski, Adminer'ın kendi (sık
 * değişebilen, minified) iç koduna hiç dokunmadan kapatıyor: hangi form
 * alanı gönderilirse gönderilsin, gerçek bağlantı HER ZAMAN sunucudaki
 * oturuma yazılmış tek değerle kurulur.
 */

// launch.php ve Mongo yöneticisi kendi bilet/oturum akışını yürütür. Mongo
// sayfasını burada engellemek, bileti index.php'ye ulaşmadan tüketilmiş gibi
// gösterirdi. Yalnız bu kesin yol istisnadır; Adminer'ın diğer tüm yolları
// aşağıdaki hedef zorlamasına tabidir.
$script = $_SERVER['SCRIPT_NAME'] ?? '';
if ($script === '/launch.php' || str_starts_with($script, '/mongo/')
    || $script === '/pma-launch.php' || $script === '/pma-logout.php') {
    return;
}

// phpMyAdmin (yalnız MySQL): hedef signon oturumunda, burada yalnız o
// oturuma imzalı ve süresi dolmamış kapı çerezini zorunlu kılıyoruz. Geçerli
// kapı yoksa phpMyAdmin'in hiçbir PHP sayfası (giriş formu dahil) çalışmaz.
// CSP/X-Frame-Options'ı phpMyAdmin kendisi gönderiyor; ikinci bir CSP onun
// betiklerini kırar.
$scriptFile = realpath((string) ($_SERVER['SCRIPT_FILENAME'] ?? '')) ?: '';
if (str_starts_with($script, '/phpmyadmin/') || str_starts_with($scriptFile, '/var/www/html/phpmyadmin/')) {
    require_once '/opt/dbadmin/pma-gate.php';
    header('Referrer-Policy: same-origin');
    header('X-Content-Type-Options: nosniff');
    if (!dv_pma_gate_valid($_COOKIE, time())) {
        dv_pma_page(403, 'Oturum bulunamadı ya da süresi doldu', 'Bu sayfaya doğrudan erişilemez. Panelden phpMyAdmin düğmesine tekrar tıklayın.');
    }
    if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST'
        && !adminer_request_origin_is_trusted($_SERVER['HTTP_ORIGIN'] ?? null)) {
        http_response_code(403);
        exit('Untrusted request origin');
    }
    // LOAD DATA LOCAL INFILE istemci tarafında yerel dosya okumayı açar
    // (ör. /proc/self/environ); paylaşılan konteynerde buna asla izin verilmez.
    foreach ([$_GET, $_POST, $_REQUEST] as $input) {
        $format = $input['format'] ?? null;
        if ($format !== null && (!is_string($format) || strtolower(trim($format)) === 'ldi')) {
            http_response_code(403);
            exit('This import format is disabled.');
        }
    }
    return;
}

header('Cache-Control: no-store');
header('Referrer-Policy: same-origin');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header("Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

session_set_cookie_params(['secure' => adminer_session_cookie_secure(), 'httponly' => true, 'samesite' => 'Lax']);
session_start();

$target = $_SESSION['db_admin_target'] ?? null;
$expiresAt = $_SESSION['db_admin_expires_at'] ?? 0;

if (!is_array($target) || time() > (int) $expiresAt) {
    unset($_SESSION['db_admin_target'], $_SESSION['db_admin_expires_at']);
    http_response_code(403);
    header('Content-Type: text/html; charset=utf-8');
    echo '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<body style="font:15px -apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;max-width:420px;margin:80px auto;padding:0 16px;text-align:center;color:#aab3bd;background:#06080b;color-scheme:dark">'
        . '<h1 style="font-size:20px;font-weight:600;letter-spacing:-0.02em;color:#f2f5f7">Oturum bulunamadı ya da süresi doldu</h1>'
        . '<p>Bu sayfaya doğrudan erişilemez. Panelden “Veritabanını yönet” düğmesine tekrar tıklayın.</p>'
        . '</body>';
    exit;
}

// Only the one-use launch exchange may enter Adminer's authentication flow.
// Normal mutations must keep their original CSRF token and cannot supply auth.
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
    if (!adminer_request_origin_is_trusted($_SERVER['HTTP_ORIGIN'] ?? null)) {
        http_response_code(403);
        exit('Untrusted request origin');
    }

    if (!isset($_POST['auth']) && !isset($_POST['login_nonce'])) {
        return;
    }

    $nonce = $_POST['login_nonce'] ?? null;
    $expectedNonce = $_SESSION['db_admin_login_nonce'] ?? null;
    if (!is_string($nonce) || !is_string($expectedNonce)
        || !hash_equals($expectedNonce, $nonce)
        || count($_POST) !== 2 || !is_array($_POST['auth'] ?? null)) {
        http_response_code(403);
        exit('Invalid login exchange');
    }
    unset($_SESSION['db_admin_login_nonce'], $_POST['login_nonce']);
    $_POST['auth'] = [
        'driver' => $target['engine'],
        'server' => $target['host'] . ':' . $target['port'],
        'username' => $target['username'],
        'password' => $target['password'],
        'db' => $target['database'],
        // Oturum kapanınca tarayıcıda kalıcı bir Adminer çerezi bırakmayalım.
        'permanent' => '',
    ];
}

<?php
/**
 * phpMyAdmin giriş kapısı — pma-launch.php, pma-logout.php ve
 * enforce-prepend.php tarafından paylaşılır. Web kökü DIŞINA
 * (/opt/dbadmin/pma-gate.php) kurulur; doğrudan istenemez.
 *
 * Model: pma-launch.php tek kullanımlık bileti çözüp phpMyAdmin'in "signon"
 * PHP oturumuna (DVPMASESSID) TEK hedefi yazar ve ayrıca o oturum kimliğine
 * bağlı, HMAC ile imzalı, süreli bir kapı çerezi (dv_pma_gate) bırakır.
 * enforce-prepend.php /phpmyadmin/ altındaki HER PHP isteğinde bu çerezi
 * doğrular: oturum yok/süresi dolmuş/imza geçersizse phpMyAdmin hiç çalışmaz
 * (giriş formu dahil hiçbir sayfası görünmez).
 */

declare(strict_types=1);

const DV_PMA_SIGNON_SESSION = 'DVPMASESSID';
const DV_PMA_GATE_COOKIE = 'dv_pma_gate';
const DV_PMA_GATE_KEY_FILE = '/run/dbadmin/pma-gate.key';
const DV_PMA_SESSION_ID = '/^[A-Za-z0-9,-]{22,256}$/';
// phpMyAdmin'in kendi ve signon oturumları Adminer'ın PHP oturum deposundan
// AYRI bir dizinde tutulur (config.inc.php SessionSavePath ile aynı).
const DV_PMA_SESSION_DIR = '/var/lib/phpmyadmin/sessions';

function dv_pma_gate_key(): ?string
{
    $key = @file_get_contents(DV_PMA_GATE_KEY_FILE);
    if (!is_string($key)) {
        return null;
    }
    $key = trim($key);
    return strlen($key) >= 64 ? $key : null;
}

function dv_pma_gate_mac(string $key, string $sessionId, int $expiresAt): string
{
    return hash_hmac('sha256', $sessionId . '|' . $expiresAt, $key);
}

function dv_pma_gate_value(string $sessionId, int $expiresAt): ?string
{
    $key = dv_pma_gate_key();
    return $key === null ? null : $expiresAt . '.' . dv_pma_gate_mac($key, $sessionId, $expiresAt);
}

/** Geçerli, süresi dolmamış ve bu signon oturumuna imzalı bir kapı çerezi var mı? */
function dv_pma_gate_valid(array $cookies, int $now): bool
{
    $sessionId = $cookies[DV_PMA_SIGNON_SESSION] ?? null;
    $gate = $cookies[DV_PMA_GATE_COOKIE] ?? null;
    if (!is_string($sessionId) || !is_string($gate) || !preg_match(DV_PMA_SESSION_ID, $sessionId)
        || !preg_match('/^(\d{10})\.([a-f0-9]{64})$/', $gate, $parts)) {
        return false;
    }
    $expiresAt = (int) $parts[1];
    $key = dv_pma_gate_key();
    if ($expiresAt < $now || $key === null) {
        return false;
    }
    return hash_equals(dv_pma_gate_mac($key, $sessionId, $expiresAt), $parts[2]);
}

function dv_pma_cookie_options(int $expires): array
{
    return ['expires' => $expires, 'path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Lax'];
}

/** Signon oturumunu ve phpMyAdmin'in kendi oturum çerezlerini temizler. */
function dv_pma_forget_cookies(): void
{
    setcookie(DV_PMA_SIGNON_SESSION, '', dv_pma_cookie_options(1));
    setcookie(DV_PMA_GATE_COOKIE, '', dv_pma_cookie_options(1));
    foreach (['phpMyAdmin', 'phpMyAdmin_https'] as $name) {
        setcookie($name, '', ['expires' => 1, 'path' => '/phpmyadmin/', 'secure' => true, 'httponly' => true, 'samesite' => 'Strict']);
    }
}

function dv_pma_page(int $status, string $title, string $message): never
{
    http_response_code($status);
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store');
    echo '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<body style="font:15px -apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;max-width:420px;margin:80px auto;padding:0 16px;text-align:center;color:#aab3bd;background:#06080b;color-scheme:dark">'
        . '<h1 style="font-size:20px;font-weight:600;letter-spacing:-0.02em;color:#f2f5f7">' . htmlspecialchars($title, ENT_QUOTES) . '</h1>'
        . '<p>' . htmlspecialchars($message, ENT_QUOTES) . '</p></body>';
    exit;
}

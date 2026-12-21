<?php
/**
 * Panelin "phpMyAdmin ile aç" düğmesinin gittiği yer (yalnız MySQL).
 *
 * host-api `POST /managed-databases/:id/session` ({"tool":"phpmyadmin"}) ile
 * ürettiği tek kullanımlık bileti burada Redis'ten GETDEL ile OKUYUP SİLİYORUZ
 * ve phpMyAdmin'in `auth_type = 'signon'` oturumuna (DVPMASESSID) TEK hedefi
 * yazıyoruz. phpMyAdmin'in giriş formu yok; sunucu, port, kullanıcı ve şifre
 * yalnızca bu sunucu tarafı oturumdan gelir (bkz. phpmyadmin/config.inc.php).
 * Bağlantı sırları tarayıcıya hiç yazılmaz.
 *
 * Bilet yoksa (ör. phpMyAdmin SignonURL olarak buraya yönlendirdiğinde)
 * yalnız "panelden tekrar açın" sayfası gösterilir.
 */

declare(strict_types=1);

require_once '/opt/dbadmin/pma-gate.php';

header('Cache-Control: no-store');
header('Referrer-Policy: same-origin');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header("Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");

const DV_PMA_TICKET_PREFIX = 'pmaadmin:ticket:';
const DV_PMA_RETRY = 'Panelden phpMyAdmin düğmesine tekrar tıklayın.';

$ticket = (string) ($_GET['ticket'] ?? '');
// host-api crypto.randomBytes(32).toString('base64url') üretiyor (43 karakter).
if (!preg_match('/^[A-Za-z0-9_-]{43}$/', $ticket)) {
    dv_pma_page(400, 'Oturum bulunamadı ya da süresi doldu', DV_PMA_RETRY);
}

$redis = new Redis();
try {
    $redis->connect(getenv('REDIS_HOST') ?: '127.0.0.1', (int) (getenv('REDIS_PORT') ?: 6379), 3.0);
    $redisPassword = getenv('REDIS_PASSWORD');
    if ($redisPassword !== false && $redisPassword !== '') {
        $redis->auth($redisPassword);
    }
    $redisDb = getenv('REDIS_DB');
    if ($redisDb !== false && $redisDb !== '') {
        $redis->select((int) $redisDb);
    }
    // GETDEL: okuma ve silme tek atomik komut; aynı bilet iki kez çözülemez.
    $raw = $redis->getDel(DV_PMA_TICKET_PREFIX . $ticket);
} catch (\Throwable $error) {
    dv_pma_page(503, 'Giriş yapılamadı', 'Veritabanı yönetim servisine şu anda ulaşılamıyor.');
}

if (!is_string($raw) || $raw === '') {
    dv_pma_page(403, 'Giriş yapılamadı', 'Bu bilet geçersiz, süresi dolmuş ya da zaten kullanılmış. ' . DV_PMA_RETRY);
}

$target = json_decode($raw, true);
$port = is_array($target) ? ($target['port'] ?? null) : null;
if (
    !is_array($target)
    || ($target['engine'] ?? null) !== 'mysql'
    || !is_string($target['host'] ?? null) || !preg_match('/^[A-Za-z0-9._-]{1,253}$/', $target['host'])
    || !is_int($port) || $port < 1 || $port > 65535
    || !is_string($target['database'] ?? null) || $target['database'] === ''
    || !is_string($target['username'] ?? null) || $target['username'] === ''
    || !is_string($target['password'] ?? null) || $target['password'] === ''
) {
    dv_pma_page(400, 'Giriş yapılamadı', 'Bilet bozuk. ' . DV_PMA_RETRY);
}

$sessionTtl = max(60, (int) (getenv('DB_ADMIN_SESSION_TTL_SECONDS') ?: 1800));
$expiresAt = time() + $sessionTtl;

session_save_path(DV_PMA_SESSION_DIR);
session_name(DV_PMA_SIGNON_SESSION);
session_set_cookie_params(['lifetime' => 0, 'path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Lax']);
session_start();
// Önceki signon verisini ve kimliğini at: oturum sabitleme yok, eski hedef yok.
session_regenerate_id(true);
$_SESSION = [
    'PMA_single_signon_user' => $target['username'],
    'PMA_single_signon_password' => $target['password'],
    'PMA_single_signon_host' => $target['host'],
    'PMA_single_signon_port' => (string) $port,
    // Yalnız biletteki veritabanı listelenir; sunucu girdisi zaten tek.
    'PMA_single_signon_cfgupdate' => ['only_db' => $target['database']],
    'PMA_single_signon_HMAC_secret' => bin2hex(random_bytes(16)),
    'dv_expires_at' => $expiresAt,
];
$sessionId = session_id();
session_write_close();

$gate = dv_pma_gate_value($sessionId, $expiresAt);
if ($gate === null) {
    dv_pma_page(503, 'Giriş yapılamadı', 'phpMyAdmin şu anda yapılandırılmamış.');
}
setcookie(DV_PMA_GATE_COOKIE, $gate, dv_pma_cookie_options($expiresAt));
// Önceki bir hedefin phpMyAdmin oturumu yeni girişe taşınmasın.
foreach (['phpMyAdmin', 'phpMyAdmin_https'] as $name) {
    setcookie($name, '', ['expires' => 1, 'path' => '/phpmyadmin/', 'secure' => true, 'httponly' => true, 'samesite' => 'Strict']);
}

header('Location: /phpmyadmin/index.php', true, 303);
exit;

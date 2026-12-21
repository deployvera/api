<?php
/**
 * Panelin "Veritabanını yönet" düğmesinin gittiği yer.
 *
 * host-api `POST /database-connections/:id/session` ile ürettiği tek
 * kullanımlık bileti burada Redis'ten OKUYUP SİLİYORUZ (GETDEL — aynı
 * bilet ikinci kez asla çözülemez), sonucu bu PHP oturumuna "izinli hedef"
 * olarak yazıyoruz (bkz. enforce-prepend.php) ve tarayıcıyı gerçek
 * Adminer'a, otomatik gönderilen bir giriş formuyla yönlendiriyoruz.
 *
 * Gerçek host/port/kullanıcı adı/şifre bu sayfanın HTML çıktısına hiç
 * yazılmıyor — yalnızca sunucu tarafındaki $_SESSION'a.
 */

header('Cache-Control: no-store');
header('Referrer-Policy: same-origin');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header("Content-Security-Policy: default-src 'none'; form-action 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
require_once __DIR__ . '/origin-guard.php';
session_set_cookie_params(['secure' => adminer_session_cookie_secure(), 'httponly' => true, 'samesite' => 'Lax']);
session_start();

function fail(string $message): never {
    http_response_code(400);
    header('Content-Type: text/html; charset=utf-8');
    echo '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<body style="font:15px -apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;max-width:420px;margin:80px auto;padding:0 16px;text-align:center;color:#aab3bd;background:#06080b;color-scheme:dark">'
        . '<h1 style="font-size:20px;font-weight:600;letter-spacing:-0.02em;color:#f2f5f7">Giriş yapılamadı</h1><p>' . htmlspecialchars($message, ENT_QUOTES) . '</p>'
        . '<p>Panelden “Veritabanını yönet” düğmesine tekrar tıklayın.</p></body>';
    exit;
}

$ticket = (string) ($_GET['ticket'] ?? '');
// host-api tarafı crypto.randomBytes(32).toString('base64url') üretiyor.
if (!preg_match('/^[A-Za-z0-9_-]{32,64}$/', $ticket)) {
    fail('Geçersiz bilet.');
}

$redis = new Redis();
try {
    $redis->connect(getenv('REDIS_HOST') ?: '127.0.0.1', (int) (getenv('REDIS_PORT') ?: 6379), 3.0);
    $password = getenv('REDIS_PASSWORD');
    if ($password !== false && $password !== '') {
        $redis->auth($password);
    }
    $db = getenv('REDIS_DB');
    if ($db !== false && $db !== '') {
        $redis->select((int) $db);
    }
} catch (\Throwable $e) {
    fail('Veritabanı yönetim servisine şu anda ulaşılamıyor.');
}

// GETDEL: okuma ve silme TEK atomik komut — iki isteğin aynı bileti
// yarışarak kullanması durumunda yalnızca biri kazanır.
$raw = $redis->getDel('dbadmin:ticket:' . $ticket);
if ($raw === false || $raw === null) {
    fail('Bu bilet geçersiz, süresi dolmuş ya da zaten kullanılmış.');
}

$target = json_decode($raw, true);
if (
    !is_array($target)
    || !in_array($target['engine'] ?? null, ['pgsql', 'mysql'], true)
    || empty($target['host']) || empty($target['port'])
    || empty($target['database']) || empty($target['username'])
) {
    fail('Bilet bozuk.');
}

// launch.php'nin kendi oturumu: "içeri girme" bileti tek kullanımlıktı,
// bundan sonrası Adminer'da gezinilen SÜRE için ayrı, biraz daha uzun bir
// pencere. Süre dolunca enforce-prepend.php tekrar bilet ister.
$sessionTtl = (int) (getenv('DB_ADMIN_SESSION_TTL_SECONDS') ?: 1800);
session_regenerate_id(true);
$_SESSION['db_admin_target'] = $target;
$_SESSION['db_admin_expires_at'] = time() + $sessionTtl;
$loginNonce = bin2hex(random_bytes(32));
$_SESSION['db_admin_login_nonce'] = $loginNonce;

// Gerçek değerler yalnızca sunucu tarafında tutuluyor. Tarayıcıya yalnız
// zararsız yer tutucular gidiyor; enforce-prepend.php bunları oturumdaki
// izinli hedefle değiştirecek.
header('Content-Type: text/html; charset=utf-8');
?>
<!doctype html>
<meta charset="utf-8">
<title>Veritabanına bağlanılıyor…</title>
<body style="font:15px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;text-align:center;margin:0;padding-top:120px;min-height:100vh;box-sizing:border-box;color:#aab3bd;background:#06080b;color-scheme:dark">
  <p>Veritabanına bağlanılıyor…</p>
  <form id="f" method="post" action="adminer.php">
    <input type="hidden" name="login_nonce" value="<?= htmlspecialchars($loginNonce, ENT_QUOTES) ?>">
    <input type="hidden" name="auth[driver]" value="pgsql">
    <input type="hidden" name="auth[server]" value="localhost:5432">
    <input type="hidden" name="auth[username]" value="ticket">
    <input type="hidden" name="auth[password]" value="">
    <input type="hidden" name="auth[db]" value="ticket">
    <noscript><button type="submit">Devam et</button></noscript>
  </form>
  <script>document.getElementById('f').submit();</script>
</body>
</html>

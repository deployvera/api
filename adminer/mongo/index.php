<?php
header('Cache-Control: no-store');
header('X-Frame-Options: DENY');
header('Referrer-Policy: same-origin');
session_start();

function failMongoPage(string $message): never {
    http_response_code(400);
    echo '<!doctype html><meta charset="utf-8"><p>' . htmlspecialchars($message, ENT_QUOTES, 'UTF-8') . '</p>';
    exit;
}

$ticket = (string) ($_GET['ticket'] ?? '');
if ($ticket !== '') {
    if (!preg_match('/^[A-Za-z0-9_-]{32,64}$/', $ticket)) failMongoPage('Geçersiz bilet.');
    $redis = new Redis();
    try {
        $redis->connect(getenv('REDIS_HOST') ?: '127.0.0.1', (int) (getenv('REDIS_PORT') ?: 6379), 3);
        if (getenv('REDIS_PASSWORD')) $redis->auth(getenv('REDIS_PASSWORD'));
        if (getenv('REDIS_DB') !== false && getenv('REDIS_DB') !== '') $redis->select((int) getenv('REDIS_DB'));
    } catch (Throwable $error) {
        failMongoPage('Yönetim servisine ulaşılamıyor.');
    }
    $raw = $redis->getDel('mongoadmin:ticket:' . $ticket);
    if (!$raw) failMongoPage('Bilet geçersiz, süresi dolmuş ya da kullanılmış.');
    $target = json_decode($raw, true);
    if (!is_array($target) || empty($target['host']) || empty($target['database']) || empty($target['username']) || empty($target['password'])) failMongoPage('Bilet bozuk.');
    session_regenerate_id(true);
    $_SESSION['mongo_target'] = $target;
    $_SESSION['mongo_expires_at'] = time() + (int) (getenv('DB_ADMIN_SESSION_TTL_SECONDS') ?: 1800);
    header('Location: /mongo/', true, 303);
    exit;
}

$target = $_SESSION['mongo_target'] ?? null;
if (!$target || time() > ($_SESSION['mongo_expires_at'] ?? 0)) {
    session_destroy();
    failMongoPage('Oturum sona erdi. Panelden yeniden Yönet seçin.');
}

try {
    $uri = 'mongodb://' . rawurlencode($target['username']) . ':' . rawurlencode($target['password'])
        . '@' . $target['host'] . ':' . ($target['port'] ?? 27017) . '/' . $target['database'] . '?authSource=admin';
    $manager = new MongoDB\Driver\Manager($uri);
    $cursor = $manager->executeCommand($target['database'], new MongoDB\Driver\Command(['listCollections' => 1]));
    $collections = [];
    foreach ($cursor as $row) $collections[] = $row->name;
} catch (Throwable $error) {
    failMongoPage('MongoDB bağlantısı kurulamadı.');
}

$selected = (string) ($_GET['collection'] ?? '');
if ($selected && !in_array($selected, $collections, true)) $selected = '';
$documents = [];
if ($selected) {
    try {
        $query = new MongoDB\Driver\Query([], ['limit' => 50, 'sort' => ['_id' => -1]]);
        foreach ($manager->executeQuery($target['database'] . '.' . $selected, $query) as $document) {
            $documents[] = json_encode($document, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE);
        }
    } catch (Throwable $error) {
        failMongoPage('Belgeler okunamadı.');
    }
}
?>
<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DeployVera MongoDB</title>
<style>body{font:15px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;margin:40px auto;max-width:1000px;padding:0 16px;background:#06080b;color:#aab3bd;color-scheme:dark}h1{color:#f2f5f7;font-weight:600;letter-spacing:-0.02em}a{color:#c6f35c;margin-right:12px}pre{background:#0e1217;border:1px solid #1b2028;color:#f2f5f7;padding:14px;overflow:auto;border-radius:10px;font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace}</style>
<h1>MongoDB · <?= htmlspecialchars($target['database'], ENT_QUOTES, 'UTF-8') ?></h1>
<p>Salt okunur oturum · en fazla 50 belge gösterilir.</p>
<p><?php foreach ($collections as $name): ?><a href="?collection=<?= urlencode($name) ?>"><?= htmlspecialchars($name, ENT_QUOTES, 'UTF-8') ?></a><?php endforeach; ?></p>
<?php if ($selected): ?><h2><?= htmlspecialchars($selected, ENT_QUOTES, 'UTF-8') ?></h2><?php foreach ($documents as $document): ?><pre><?= htmlspecialchars($document, ENT_QUOTES, 'UTF-8') ?></pre><?php endforeach; ?><?php endif; ?>

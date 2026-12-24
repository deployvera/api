<?php
require getenv('ADMINER_ORIGIN_GUARD_FILE') ?: '/opt/dbadmin/origin-guard.php';

$cases = [
    ['https://db.deployvera.com', true],
    ['HTTPS://DB.DEPLOYVERA.COM:443', true],
    ['https://db.deployvera.com.', true],
    ['http://db.deployvera.com', false],
    ['https://db.deployvera.com.evil.test', false],
    ['https://evil.test', false],
    ['https://internal-adminer:8080', false],
    ['https://db.deployvera.com/path', false],
    ['https://user@db.deployvera.com', false],
    ['', false],
    [null, false],
];

foreach ($cases as [$origin, $expected]) {
    if (adminer_request_origin_is_trusted($origin) !== $expected) {
        throw new RuntimeException('Adminer Origin guard smoke failed.');
    }
}

if (!adminer_request_origin_is_trusted('https://adminer.example.test', 'https://adminer.example.test')
    || adminer_request_origin_is_trusted('https://db.deployvera.com', 'https://adminer.example.test')) {
    throw new RuntimeException('Adminer Origin guard did not enforce its configured origin.');
}

// Plain http is rejected unless the operator allow-lists that exact origin.
$lan = 'http://db.192.168.10.47.sslip.io';
$http = [
    [$lan, $lan, true],
    ['HTTP://DB.192.168.10.47.SSLIP.IO:80', $lan, true],
    ['http://evil.test', $lan, false],
    ['http://db.192.168.10.47.sslip.io:8080', $lan, false],
    ['http://db.192.168.10.47.sslip.io/path', $lan, false],
    [$lan, '', false],
    [$lan, 'https://db.ea.acme.example', false],
    ['https://db.ea.acme.example', $lan, true],
];
foreach ($http as [$origin, $allowed, $expected]) {
    if (adminer_request_origin_is_trusted($origin, 'https://db.ea.acme.example', $allowed) !== $expected) {
        throw new RuntimeException('Adminer http allow-list smoke failed for ' . $origin);
    }
}
if (adminer_allowed_http_origins('https://a.test, http://b.test ,,http://c.test:81') !== ['http://b.test']) {
    throw new RuntimeException('Adminer http allow-list parse smoke failed.');
}
// Cookie stays Secure by default and behind https; only an allow-listed http install drops it.
$cookie = [
    ['https', $lan, true], ['', $lan, true], ['http', '', true], ['http', 'https://x.test', true], ['http', $lan, false],
];
foreach ($cookie as [$proto, $allowed, $expected]) {
    if (adminer_session_cookie_secure($proto, $allowed) !== $expected) {
        throw new RuntimeException('Adminer cookie-secure smoke failed for ' . $proto . '/' . $allowed);
    }
}

echo "Adminer Origin guard smoke ok\n";

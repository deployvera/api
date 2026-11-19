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

echo "Adminer Origin guard smoke ok\n";

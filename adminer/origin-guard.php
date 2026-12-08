<?php

/**
 * Normalize a browser origin without path/query/userinfo. https is always
 * accepted; plain http only when the caller opts in (see
 * adminer_allowed_http_origins) and only on the default port 80.
 */
function adminer_normalize_origin(?string $value, bool $allowHttp = false): ?string
{
    if (!is_string($value) || trim($value) === '') {
        return null;
    }

    $parts = parse_url(trim($value));
    $scheme = is_array($parts) ? strtolower((string) ($parts['scheme'] ?? '')) : '';
    $defaultPort = $scheme === 'http' ? 80 : 443;
    if (!is_array($parts)
        || !($scheme === 'https' || ($allowHttp && $scheme === 'http'))
        || !isset($parts['host'])
        || isset($parts['user'])
        || isset($parts['pass'])
        || isset($parts['query'])
        || isset($parts['fragment'])
        || (isset($parts['path']) && $parts['path'] !== '' && $parts['path'] !== '/')
        || (isset($parts['port']) && (int) $parts['port'] !== $defaultPort)) {
        return null;
    }

    $host = strtolower(rtrim((string) $parts['host'], '.'));
    if ($host === '' || preg_match('/[^a-z0-9.-]/', $host) || str_contains($host, '..')) {
        return null;
    }

    return $scheme . '://' . $host;
}

/**
 * Exact plain-http origins an operator explicitly allows for a LAN-only
 * install (ADMINER_ALLOW_HTTP_ORIGINS, comma-separated, e.g.
 * "http://db.192.168.10.47.sslip.io"). Empty by default: the shared public
 * install stays https-only.
 */
function adminer_allowed_http_origins(?string $raw = null): array
{
    $raw ??= (string) (getenv('ADMINER_ALLOW_HTTP_ORIGINS') ?: '');
    $origins = [];
    foreach (explode(',', $raw) as $item) {
        $normalized = adminer_normalize_origin($item, true);
        if ($normalized !== null && str_starts_with($normalized, 'http://')) {
            $origins[] = $normalized;
        }
    }
    return $origins;
}

/**
 * Session cookies stay Secure unless the request arrived over plain http
 * through the proxy AND that origin was explicitly allowed above.
 */
function adminer_session_cookie_secure(?string $forwardedProto = null, ?string $allowedRaw = null): bool
{
    $forwardedProto ??= (string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '');
    if (strtolower(trim($forwardedProto)) !== 'http') {
        return true;
    }
    return adminer_allowed_http_origins($allowedRaw) === [];
}

/**
 * Check against the configured public origin rather than HTTP_HOST, which a
 * reverse proxy may replace with an internal hostname or port.
 */
function adminer_request_origin_is_trusted(?string $origin, ?string $expectedOrigin = null, ?string $allowedHttpRaw = null): bool
{
    $expectedOrigin ??= getenv('ADMINER_PUBLIC_ORIGIN') ?: 'https://db.deployvera.com';
    $normalizedExpected = adminer_normalize_origin($expectedOrigin);
    $normalizedOrigin = adminer_normalize_origin($origin);
    if ($normalizedOrigin !== null) {
        return $normalizedExpected !== null && hash_equals($normalizedExpected, $normalizedOrigin);
    }

    $httpOrigin = adminer_normalize_origin($origin, true);
    if ($httpOrigin === null) {
        return false;
    }
    foreach (adminer_allowed_http_origins($allowedHttpRaw) as $allowed) {
        if (hash_equals($allowed, $httpOrigin)) {
            return true;
        }
    }
    return false;
}

<?php

{
    if (!is_string($value) || trim($value) === '') {
        return null;
    }

    $parts = parse_url(trim($value));
    if (!is_array($parts)
        || !isset($parts['host'])
        || isset($parts['user'])
        || isset($parts['pass'])
        || isset($parts['query'])
        || isset($parts['fragment'])
        || (isset($parts['path']) && $parts['path'] !== '' && $parts['path'] !== '/')
        return null;
    }

    $host = strtolower(rtrim((string) $parts['host'], '.'));
    if ($host === '' || preg_match('/[^a-z0-9.-]/', $host) || str_contains($host, '..')) {
        return null;
    }

}

/**
 * Check against the configured public origin rather than HTTP_HOST, which a
 * reverse proxy may replace with an internal hostname or port.
 */
{
    $expectedOrigin ??= getenv('ADMINER_PUBLIC_ORIGIN') ?: 'https://db.deployvera.com';
    $normalizedExpected = adminer_normalize_origin($expectedOrigin);

}

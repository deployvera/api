# Paylaşımlı, tek kullanımlık biletle giriş yapılan Adminer.
#
# Bu konteynerin doğrudan public erişimi olabilir (kullanıcı tarayıcısı
# buraya gelmeli) AMA gerçek DB hedeflerine yalnız iç ağdan ulaşabilmeli —
# Coolify'da bu servisi müşteri veritabanlarıyla AYNI özel ağa/projeye
# koyun, host-api'nin ise yalnızca Redis'e (bilet üretimi/çözümü) ortak
# eriştiğinden emin olun. Bkz. README.md.
FROM node:24-bookworm-slim AS mongo
WORKDIR /opt/mongo-express
COPY mongo-express/package*.json ./
RUN npm ci --ignore-scripts
COPY mongo-express/ ./
RUN cp webpack.upstream.mjs node_modules/mongo-express/webpack.config.mjs \
    && cd node_modules/mongo-express && NODE_ENV=production ../.bin/webpack --config webpack.config.mjs \
    && cd /opt/mongo-express && node harden.mjs && npm prune --omit=dev --ignore-scripts

FROM php:8.3-apache-bookworm
COPY --from=mongo /usr/local/bin/node /usr/local/bin/node
COPY --from=mongo /opt/mongo-express /opt/mongo-express

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libpq-dev \
        default-mysql-client \
    && docker-php-ext-install pdo_pgsql pdo_mysql mysqli \
    && curl -fsSL --retry 3 https://pecl.php.net/get/redis-6.3.0.tgz -o /tmp/redis.tgz \
    && echo '0d5141f634bd1db6c1ddcda053d25ecf2c4fc1c395430d534fd3f8d51dd7f0b5  /tmp/redis.tgz' | sha256sum -c - \
    && pecl install /tmp/redis.tgz \
    && docker-php-ext-enable redis \
    && apt-get purge -y --auto-remove \

# auto_prepend_file: enforce-prepend.php HER PHP isteğinden önce çalışır —
# bkz. dosyanın kendi açıklaması. session.cookie_httponly/samesite ekstra
# bir savunma katmanı (XSS ile çerez çalınsa bile SameSite=Lax CSRF'i
# zorlaştırır).
RUN { \
        echo 'auto_prepend_file = /var/www/html/enforce-prepend.php'; \
        echo 'session.cookie_httponly = 1'; \
        echo 'session.cookie_secure = 1'; \
        echo 'session.cookie_samesite = Lax'; \
        echo 'session.use_only_cookies = 1'; \
        echo 'session.use_strict_mode = 1'; \
        echo 'expose_php = Off'; \
    } > /usr/local/etc/php/conf.d/adminer.ini

COPY mongo-proxy.conf /etc/apache2/conf-available/mongo-proxy.conf
COPY start.sh /usr/local/bin/start-db-admin
RUN chmod +x /usr/local/bin/start-db-admin
ENV COMPASS_TLS_DIR=/run/compass-tls
CMD ["start-db-admin"]

# Adminer'ın kendi dosya güncelleme kontrolü/eklenti sistemi burada devre
# dışı — tek dosya, sabit sürüm, elle güncellenir (bkz. README "Güncelleme").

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

# Redis Commander: her tarayıcı oturumu için tek bağlantılık, loopback'e
# bağlı ayrı bir süreç (bkz. redis-commander/gateway.mjs). Bağımlılıklar
# package-lock ile sabit; harden.mjs bağlantı ekleme arayüzünü kaldırır.
FROM node:24-bookworm-slim AS rediscommander
WORKDIR /opt/redis-commander
COPY redis-commander/package*.json ./
RUN npm ci --ignore-scripts --omit=dev --omit=optional
COPY redis-commander/ ./
RUN node harden.mjs

FROM php:8.3-apache-bookworm
COPY --from=mongo /usr/local/bin/node /usr/local/bin/node
COPY --from=mongo /opt/mongo-express /opt/mongo-express
COPY --from=rediscommander /opt/redis-commander /opt/redis-commander

# phpMyAdmin (yalnız yönetilen MySQL). Sürüm ve SHA256 sabit; değer
# https://files.phpmyadmin.net/phpMyAdmin/<sürüm>/phpMyAdmin-<sürüm>-all-languages.tar.xz.sha256
# dosyasından alınır. Kurulum sihirbazı (setup/), örnekler (examples/ —
# içinde herkesin hedef seçebildiği signon.php örneği var), dokümantasyon ve
# config.sample KOPYALANMAZ.
ARG PHPMYADMIN_VERSION=5.2.3
ARG PHPMYADMIN_SHA256=57881348297c4412f86c410547cf76b4d8a236574dd2c6b7d6a2beebe7fc44e3

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libpq-dev \
        default-mysql-client \
        xz-utils \
    && docker-php-ext-install pdo_pgsql pdo_mysql mysqli \
    && curl -fsSL --retry 3 https://pecl.php.net/get/redis-6.3.0.tgz -o /tmp/redis.tgz \
    && echo '0d5141f634bd1db6c1ddcda053d25ecf2c4fc1c395430d534fd3f8d51dd7f0b5  /tmp/redis.tgz' | sha256sum -c - \
    && pecl install /tmp/redis.tgz \
    && docker-php-ext-enable redis \
    && apt-get purge -y --auto-remove \
    && rm -rf /var/lib/apt/lists/* /tmp/redis.tgz \
    && curl -fsSL --retry 3 "https://files.phpmyadmin.net/phpMyAdmin/${PHPMYADMIN_VERSION}/phpMyAdmin-${PHPMYADMIN_VERSION}-all-languages.tar.xz" -o /tmp/phpmyadmin.tar.xz \
    && echo "${PHPMYADMIN_SHA256}  /tmp/phpmyadmin.tar.xz" | sha256sum -c - \
    && mkdir -p /var/www/html/phpmyadmin \
    && tar -xJf /tmp/phpmyadmin.tar.xz -C /var/www/html/phpmyadmin --strip-components=1 --no-same-owner \
    && rm -rf /tmp/phpmyadmin.tar.xz \
        /var/www/html/phpmyadmin/setup \
        /var/www/html/phpmyadmin/examples \
        /var/www/html/phpmyadmin/doc \
        /var/www/html/phpmyadmin/test \
        /var/www/html/phpmyadmin/config.sample.inc.php \
        /var/www/html/phpmyadmin/show_config_errors.php \
    && install -d -o www-data -g www-data -m 0700 /var/lib/phpmyadmin/tmp /var/lib/phpmyadmin/sessions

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
        echo 'session.gc_maxlifetime = 3600'; \
        echo 'mysqli.allow_local_infile = Off'; \
    } > /usr/local/etc/php/conf.d/adminer.ini

COPY adminer.php enforce-prepend.php launch.php pma-launch.php pma-logout.php /var/www/html/
COPY pma-gate.php /opt/dbadmin/pma-gate.php
COPY origin-guard.php /opt/dbadmin/origin-guard.php
COPY origin-guard.php /var/www/html/origin-guard.php
COPY origin-guard.smoke.php /tmp/origin-guard.smoke.php
RUN php /tmp/origin-guard.smoke.php && rm /tmp/origin-guard.smoke.php
COPY phpmyadmin/config.inc.php /var/www/html/phpmyadmin/config.inc.php
COPY mongo-proxy.conf /etc/apache2/conf-available/mongo-proxy.conf
COPY redis-proxy.conf /etc/apache2/conf-available/redis-proxy.conf
COPY phpmyadmin.conf /etc/apache2/conf-available/phpmyadmin.conf
RUN a2enmod proxy proxy_http alias && a2enconf mongo-proxy redis-proxy phpmyadmin
COPY start.sh /usr/local/bin/start-db-admin
RUN chmod +x /usr/local/bin/start-db-admin
ENV COMPASS_TLS_DIR=/run/compass-tls
CMD ["start-db-admin"]

# Adminer'ın kendi dosya güncelleme kontrolü/eklenti sistemi burada devre
# dışı — tek dosya, sabit sürüm, elle güncellenir (bkz. README "Güncelleme").

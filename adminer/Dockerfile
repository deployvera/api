# Paylaşımlı, tek kullanımlık biletle giriş yapılan Adminer.
#
# Bu konteynerin doğrudan public erişimi olabilir (kullanıcı tarayıcısı
# buraya gelmeli) AMA gerçek DB hedeflerine yalnız iç ağdan ulaşabilmeli —
# Coolify'da bu servisi müşteri veritabanlarıyla AYNI özel ağa/projeye
# koyun, host-api'nin ise yalnızca Redis'e (bilet üretimi/çözümü) ortak
# eriştiğinden emin olun. Bkz. README.md.

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libpq-dev \
        default-mysql-client \
    && docker-php-ext-install pdo_pgsql pdo_mysql mysqli \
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


# Adminer'ın kendi dosya güncelleme kontrolü/eklenti sistemi burada devre
# dışı — tek dosya, sabit sürüm, elle güncellenir (bkz. README "Güncelleme").

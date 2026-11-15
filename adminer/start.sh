#!/bin/bash
set -e

# phpMyAdmin anahtarları her açılışta yeniden üretilir ve yalnız bellekte
# (/run) durur: kapı çerezi imzası (pma-gate.php) ve phpMyAdmin
# blowfish_secret. Yeniden başlatma açık phpMyAdmin oturumlarını düşürür.
install -d -m 0750 -o root -g www-data /run/dbadmin
random_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
( umask 027
  random_hex 32 > /run/dbadmin/pma-gate.key
  random_hex 16 > /run/dbadmin/pma-blowfish.key )
chgrp www-data /run/dbadmin/pma-gate.key /run/dbadmin/pma-blowfish.key
chmod 0640 /run/dbadmin/pma-gate.key /run/dbadmin/pma-blowfish.key

node /opt/mongo-express/gateway.mjs &
mongo_pid=$!
node /opt/redis-commander/gateway.mjs &
redis_pid=$!
apache2-foreground &
apache_pid=$!
cleanup() {
  kill "$mongo_pid" "$redis_pid" "$apache_pid" 2>/dev/null || true
  wait "$mongo_pid" "$redis_pid" "$apache_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT
wait -n "$mongo_pid" "$redis_pid" "$apache_pid"
exit 1

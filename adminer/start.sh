#!/bin/bash
set -e
node /opt/mongo-express/gateway.mjs &
mongo_pid=$!
apache2-foreground &
apache_pid=$!
cleanup() {
}
trap cleanup EXIT
trap 'exit 0' TERM INT
exit 1

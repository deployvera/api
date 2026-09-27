#!/bin/bash
set -e
node /opt/mongo-express/gateway.mjs &
mongo_pid=$!
apache2-foreground &
apache_pid=$!
exit 1

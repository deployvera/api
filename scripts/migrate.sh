#!/usr/bin/env sh
#
# Migration'lar tablo SAHİBİ ile çalışmalı (hosting_app değil): rol açmak,
# RLS politikası kurmak ve SECURITY DEFINER fonksiyon tanımlamak sahiplik
set -e

CONTAINER="${PG_CONTAINER:-postgres}"
DB_OWNER="${DB_OWNER:-tiramisu}"
DB="${DB_NAME:-hosting}"

for file in db/*.sql; do
  echo "→ $file"
  docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_OWNER" -d "$DB" < "$file" > /dev/null
done

echo "✓ migration tamam"

#!/usr/bin/env sh
# db/ altındaki yeni .sql dosyalarını sırayla ve yalnızca bir kez uygular.
#
# Migration'lar tablo SAHİBİ ile çalışmalı (hosting_app değil): rol açmak,
# RLS politikası kurmak ve SECURITY DEFINER fonksiyon tanımlamak sahiplik
# ister. Önceden uygulanmış dosyanın içeriği değişirse sessizce devam etmek
# yerine durur; şema değişikliği için her zaman yeni migration eklenmelidir.
set -e

CONTAINER="${PG_CONTAINER:-postgres}"
DB_OWNER="${DB_OWNER:-tiramisu}"
DB="${DB_NAME:-hosting}"

docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_OWNER" -d "$DB" > /dev/null <<'SQL'
CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
SQL

checksum_file() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

for file in db/*.sql; do
  name=$(basename "$file")

  checksum=$(checksum_file "$file")
  applied=$(docker exec -i "$CONTAINER" psql -At -v migration_name="$name" -U "$DB_OWNER" -d "$DB" <<'SQL'
SELECT checksum FROM schema_migrations WHERE filename = :'migration_name';
SQL
)

  if [ -n "$applied" ]; then
    if [ "$applied" != "$checksum" ]; then
      echo "✗ $file daha önce farklı içerikle uygulanmış; mevcut migration dosyasını değiştirmeyin" >&2
      exit 1
    fi
    echo "↷ $file (uygulanmış)"
    continue
  fi

  echo "→ $file"
  docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_OWNER" -d "$DB" < "$file" > /dev/null
  docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 \
    -v migration_name="$name" -v migration_checksum="$checksum" \
    -U "$DB_OWNER" -d "$DB" > /dev/null <<'SQL'
INSERT INTO schema_migrations (filename, checksum)
VALUES (:'migration_name', :'migration_checksum');
SQL
done

echo "✓ migration tamam"

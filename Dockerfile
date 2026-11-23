WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=deployvera-api-npm,target=/root/.npm,sharing=locked npm ci --omit=dev

# migrate-remote.mjs migration dosyalarını gerçek psql ile uyguluyor —
# bkz. scripts/migrate-remote.mjs'teki not (postgres.js'in unsafe()'i
# çok ifadeli/dolar-tırnaklı SQL dosyalarında yanlış hata veriyordu).
# Coolify'nin container health-check'i HTTP yoklaması için curl kullanır.
RUN apk add --no-cache postgresql-client curl git
WORKDIR /app
COPY --from=dependencies-env --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node . .
ENV NODE_ENV=production
EXPOSE 8000
USER node
# Açılışta önce migration'lar (bkz. scripts/migrate-remote.mjs — taze bir
# veritabanında rol/DB'yi de kendisi hazırlıyor), sonra sunucu. İkisi de
# idempotent; her yeniden başlatmada güvenle tekrar çalışır.
# Sahip (DDL) kimlik bilgileri yalnız migration sürecinde gerekir; API sürecine geçmez.
# Fast start probe, slow steady probe: Docker checks every second during the start period (healthy ~1 s after
# the server listens), then once a minute. Coolify's own healthcheck is off for this app so this one is used.
# Coolify sleeps the whole start period before its first docker inspect, so it stays just above the real boot time
# (~6-8 s incl. the idempotent migration check); raise it once the poll patch in coolify-patches/zero-downtime-swap.py is installed.
HEALTHCHECK --interval=60s --timeout=5s --start-period=15s --start-interval=1s --retries=3 \
  CMD curl -fsS http://localhost:8000/api/health >/dev/null || exit 1

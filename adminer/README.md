# Paylaşımlı Adminer — veritabanı yönetimi

Bu konteyner (`db.deployvera.com`) dört araç sunar: Adminer (PostgreSQL/MySQL),
phpMyAdmin (yalnız MySQL — müşteri MySQL kartında Adminer ile phpMyAdmin
arasında seçer), Mongo Express ve Redis Commander. Hepsi aynı modelle açılır:
host-api sahiplik + etkin hizmet + hesap onayından sonra Redis'e araç başına
önekli, kısa ömürlü, tek kullanımlık bilet yazar; panele yalnız URL döner;
konteyner bileti GETDEL ile tüketir ve yalnız o biletteki hedefe bağlanır.

Panelde "Veritabanını yönet" dendiğinde açılan, tüm müşteriler arasında
PAYLAŞILAN tek Adminer kurulumu. Tasarım kararı ve gerekçesi
`../DATA_ADDONS_DESIGN.md` → "Veritabanı yönetim erişimi" bölümünde;
uygulama ayrıntısı `enforce-prepend.php`/`launch.php` içindeki yorumlarda.

## Nasıl çalışır (özet)

1. Kullanıcı panelde bir veritabanı kaydına "Yönet" der.
2. host-api (`POST /database-connections/:id/session`) sahiplik ve hizmet
   durumunu (ACTIVE mi) doğrular, şifreyi çözer, Redis'e **çok kısa ömürlü,
   tek kullanımlık** bir bilet yazar, panele yalnızca bir `url` döner.
3. Panel o URL'yi (`.../launch.php?ticket=...`) yeni sekmede açar.
4. `launch.php` bileti Redis'ten **GETDEL** ile okuyup siler (aynı bilet
   ikinci kez asla çözülmez), sonucu kendi PHP oturumuna yazar ve tarayıcıyı
   otomatik bir form ile `adminer.php`'ye gönderir.
5. `enforce-prepend.php` — HER istekten önce çalışan `auto_prepend_file` —
   POST isteklerindeki `auth[...]` alanlarını, tarayıcı ne gönderirse
   göndersin, oturuma yazılmış TEK izinli hedefle DEĞİŞTİRİR. Geçerli bir
   oturum yoksa `adminer.php`'ye hiç girilmeden 403 döner.

Bu üç doğrulanmış özellik `../src/lib/database-connections.smoke.mjs` (Node
tarafı: sahiplik, askıya alma, tek kullanımlık bilet) ve bu dosyanın PHP
tarafı elle, gerçek bir PostgreSQL'e karşı test edildi:

- Aynı bilet ikinci kez çözülemez.
- Bilet/oturum olmadan `adminer.php`'ye doğrudan girilemez (Adminer'ın
  kendi giriş formu hiç görünmez).
- Geçerli bir oturumda BAŞKA bir `auth[server]`/`auth[db]`/`auth[username]`
  göndermeye çalışmak sessizce görmezden gelinir; bağlantı her zaman
  oturumun izinli hedefine gider.

## Bilinen sınır (dürüstçe belirtilmeli)

Panel oturumunu kapatmak (logout) ya da hizmeti o an askıya almak, halihazırda
AÇIK bir Adminer sekmesini anında kapatmaz — Adminer kendi PHP oturumunu
`DB_ADMIN_SESSION_TTL_SECONDS` (varsayılan 1800 sn/30 dk) boyunca tutar.
Bu süre sonunda (ya da tarayıcı sekmesi kapanıp yeniden açıldığında) yeni bir
bilet gerekir; o noktada güncel hizmet durumu tekrar kontrol edilir. Anlık
iptal gerekiyorsa bu süreyi kısaltmak (ör. 300 sn) bir seçenek, ama her
tıklamada yeniden ticket almayı da beraberinde getirir.

## Ortam değişkenleri

| Değişken | Açıklama |
| --- | --- |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB` | host-api ile **AYNI** Redis. Bilet oradan çözülüyor — farklı bir Redis'e bağlarsanız hiçbir bilet çözülmez. |
| `ADMINER_ALLOW_HTTP_ORIGINS` | İsteğe bağlı, yalnız şirket içi (LAN) kurulum: virgülle ayrılmış, TAM düz-http origin listesi (ör. `http://db.192.168.10.47.sslip.io`). Boşsa yalnız https kabul edilir ve oturum çerezi her zaman `Secure`. Doluyken yalnız bu origin'lerden gelen (proxy'nin `X-Forwarded-Proto: http` ilettiği) istekte çerez `Secure` olmaz. |
| `DB_ADMIN_SESSION_TTL_SECONDS` | `launch.php` sonrası Adminer'da gezinilebilecek pencere (sn). Varsayılan 1800. |
| `ADMINER_PUBLIC_ORIGIN` | Tarayıcı POST istekleri için izinli HTTPS origin'i (varsayılan `https://db.deployvera.com`). Proxy'nin ilettiği `Host` yerine sabit bu origin doğrulanır. |

Ayrıca host-api tarafında (`.env`):

| Değişken | Açıklama |
| --- | --- |
| `ADMINER_URL` | Bu konteynerin herkese açık adresi (ör. `https://db.deployvera.com`). Boşsa `POST /database-connections/:id/session` 503 `ADMINER_NOT_CONFIGURED` döner. |
| `DB_ADMIN_TICKET_TTL_SECONDS` | Biletin Redis'te ne kadar süre geçerli kalacağı (sn). Varsayılan 45 — kullanıcı tıkladıktan hemen sonra tüketilir, uzun tutmaya gerek yok. |
| `ADMINER_INTERNAL_URL` | İsteğe bağlı, yalnız şirket içi kurulum: düz http panelinden (`Origin: http://…`) gelen isteklerde tüm araçlar için bu iç adres verilir; https panel `ADMINER_URL`'yi kullanır. |
| `PHPMYADMIN_URL`, `REDIS_ADMIN_URL` | İsteğe bağlı; boşsa `ADMINER_URL` kullanılır (aynı konteyner). |

## Ağ/Coolify yerleşimi

- Bu konteyner **herkese açık** bir adreste durabilir (kullanıcı tarayıcısı
  buraya bağlanmalı).
- Müşteri veritabanlarına giden gerçek bağlantılar ise yalnızca **iç ağdan**
  kurulabilmeli: bu konteyneri müşteri veritabanlarıyla aynı Coolify
  proje/ortam ağına koyun, dışarıdan bu veritabanlarına başka bir yoldan
  (public port) erişilmediğinden ayrıca emin olun.
- `database_connections` tablosundaki `host` değerleri operatör tarafından
  girildiği için (bkz. `POST /admin/services/:id/database-connections`)
  yalnızca bu iç ağdaki gerçek adresler kaydedilmeli — dışarıdan erişilebilir
  rastgele bir host kaydetmenin bir güvenlik faydası yok, tam tersi risk.

## Yeni bir veritabanı bağlantısı kaydetmek (operatör)

Müşterinin veritabanını (host, port, motor, veritabanı adı, kullanıcı adı,
şifre) doğruladıktan sonra:

```
POST /api/admin/services/:serviceId/database-connections
{
  "engine": "pgsql",           // ya da "mysql"
  "host": "10.x.x.x",          // yalnız iç ağ adresi
  "port": 5432,
  "databaseName": "musteri_db",
  "username": "musteri_kullanici",
  "password": "…",
  "label": "Uygulama veritabanı"
}
```

Şifre AES-256-GCM ile şifrelenip saklanır, hiçbir yanıtta düz metin dönmez.

## Güncelleme

`adminer.php` https://www.adminer.org üzerinden indirilen, DEĞİŞTİRİLMEMİŞ
tek dosyalık resmi dağıtımdır (şu an v5.3.0). Güncellemek için dosyayı
yeniden indirip üzerine yazmak yeterli — `enforce-prepend.php`/`launch.php`
Adminer'ın iç koduna dokunmuyor, yalnızca `auto_prepend_file` ile dışarıdan
davranışını sınırlıyor; bu yüzden sürüm güncellemesi bu güvenlik katmanını
bozmaz.

## phpMyAdmin (yalnız MySQL)

`POST /managed-databases/:id/session` gövdesinde `{"tool":"phpmyadmin"}`
(allowlist; alan yoksa Adminer) → `/pma-launch.php?ticket=…`. `pma-launch.php`
`pmaadmin:ticket:` biletini GETDEL ile tüketir, phpMyAdmin'in `signon`
oturumuna (`DVPMASESSID`) TEK hedefi yazar ve o oturum kimliğine HMAC ile
bağlı, süreli `dv_pma_gate` çerezini bırakır. `enforce-prepend.php`
`/phpmyadmin/` altındaki her PHP isteğinde bu çerezi doğrular; yoksa
phpMyAdmin hiç çalışmaz (giriş formu yok). `phpmyadmin/config.inc.php`: tek
sunucu, `auth_type = 'signon'`, `AllowArbitraryServer = false`,
`AllowUserDropDatabase = false`, `UploadDir`/`SaveDir` boş, `ShowPhpInfo`,
sürüm kontrolü ve şifre değiştirme kapalı, `only_db` biletteki veritabanı.
LOAD DATA LOCAL (ldi) içe aktarımı reddedilir; `mysqli.allow_local_infile=Off`.
Çıkış `/pma-logout.php` signon oturumunu siler. phpMyAdmin oturumları Adminer'dan ayrı `/var/lib/phpmyadmin/sessions` deposunda. Anahtarlar (`/run/dbadmin`)
her konteyner açılışında yeniden üretilir; yeniden başlatma açık phpMyAdmin
oturumlarını kapatır.

Güncelleme: `Dockerfile`'daki `PHPMYADMIN_VERSION`/`PHPMYADMIN_SHA256`
değerlerini phpmyadmin.net'teki `.tar.xz.sha256` dosyasından alın; `setup/`,
`examples/` (herkese hedef seçtiren `signon.php` örneği içerir),
`show_config_errors.php` kopyalanmaz. Sabitleme kontrolleri
`src/lib/database-admin-tools.smoke.mjs` içinde. PHP akışının otomatik çalışma
testi yok (yerelde PHP/Docker yok); ilk dağıtımdan sonra elle doğrulayın:
bilet ikinci kez açılmaz, `/phpmyadmin/` çerezsiz 403, giriş formu görünmez.

## Redis Commander

`POST /managed-databases/:id/redis-session` → `/redis/?ticket=…`. Apache
`/redis/` yolunu loopback `redis-commander/gateway.mjs`'e (8082) iletir.
Gateway `redisadmin:ticket:` biletini GETDEL ile tüketir, hedefi doğrular
(host yalnız konteyner adı, port, parola, db 0-15) ve her oturum için
ayrıcalıksız kullanıcıyla (root ise uid 65534) ayrı bir worker açar. Worker
yalnız o bağlantıyla, `noSave` ile, 127.0.0.1'de çalışır; bağlantı
ekleme/kaldırma uçları (`/login`, `/login/detectDb`, `/logout`) 403 döner,
"Add Server" menüsü `harden.mjs` ile kaldırılır. Opak `/redis/s/<id>/` yolu
ayrıca HttpOnly/Secure/SameSite=Strict `dv_redis` çerezi ister; GET dışı
istekler `Origin: https://db.deployvera.com` ister. Oturum en fazla
`DB_ADMIN_SESSION_TTL_SECONDS` (≤1800 sn), en fazla 10 eş zamanlı (hesap başına 3; yeni oturum aynı hesabın en eskisini kapatır); süre
dolunca worker ve Redis bağlantısı kapanır. Bağımlılıklar `package-lock.json`
ile sabit (express/body-parser/qs/path-to-regexp güvenlik override'ları,
isteğe bağlı `bcrypt` kurulmaz). Test (Docker gerekmez, RESP taklidiyle):
`cd adminer/redis-commander && npm ci --ignore-scripts --omit=optional && node harden.mjs && node integration.mjs`
(ya da kökte `npm run test:db-tools`).

## Mongo Express

`/mongo/?ticket=…` consumes the existing Mongo ticket from Redis and starts an
isolated Mongo Express process, restricted to that ticket's database. Its opaque
URL also requires a separate HttpOnly/Secure cookie. Sessions expire after at
most 30 minutes; at most 10 management processes run concurrently. The worker
creates a temporary `readWrite` user in the target database and removes it on
normal session expiry/shutdown. A hard server crash can leave an orphaned
`dv_browser_*` user; its random password is never persisted or sent to the browser.

Apache continues serving Adminer, proxying only `/mongo/` to a loopback Node
gateway. MongoDB is not exposed to the public network. Mongo Express's connection
editor is disabled, and mutation requests require same-origin plus its CSRF token.

The vendored `webpack.upstream.mjs` is from mongo-express v1.1.0-rc-4
(commit a674cf11f0f94f1806c250cd24be6dc74c5e533c, MIT); the npm package omits its
compiled browser assets, so these are built in the Node stage. Dependency versions
are locked. `node mongo-express/integration.mjs` tests against disposable MongoDB
on localhost:27019 and Redis on localhost:6389 (see the test for credentials).

## Temporary Compass access

Mongo Express remains available. The panel can also create a 30-minute TLS TCP
session on `db.deployvera.com:27100-27109`, restricted to the API-observed client
IP and a generated `readWrite` user in the selected database. IP changes require
new access. No application connection string is changed. No Mongo port is
published directly. The gateway forwards only an authorized session's port to
its internal database. Close/expiry destroys open sockets and drops the user.
A new session for the same account/database closes the previous one. Ten sessions
and twenty proxied connections per session are the current capacity ceiling.

API ownership uses the existing RLS lookup; creating access requires scoped
password/2FA reauthentication. Status and revoke also check ownership. Secrets
live in memory and short-lived Redis request/response records, not browser
storage. Restart disconnects sessions; as with Mongo Express, abrupt termination
may leave an orphan database user, but no external route or saved password.
Redis failure disconnects sessions rather than keeping access open.

Deployment prerequisite: export only the db.deployvera.com certificate using
`scripts/ops/export-compass-certificate.py`, schedule it hourly to follow ACME
renewals, and mount `/data/deployvera/compass-tls` read-only at `/run/compass-tls`.
Never mount the ACME account store. Publish the above port range to the gateway
container, preserving the source IP; do not proxy it through an HTTP load balancer.
No certificate/disabled mount means Compass stays disabled. API returns 503.
Removing port mappings and the panel button disables the feature on rollback.

Regression: run `node adminer/mongo-express/compass.integration.mjs` with disposable
Mongo 8.2 at localhost:27019 (testadmin/test-only), Redis at localhost:6389, and
`TEST_TLS_DIR` containing tls.pem (key+cert) and cert.pem (test CA), SAN localhost.
The check performs CRUD, rejects access to another database and from a wrong IP,
and verifies both revoke and expiry terminate already-connected clients.

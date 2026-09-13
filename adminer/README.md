# Paylaşımlı Adminer — veritabanı yönetimi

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
| `DB_ADMIN_SESSION_TTL_SECONDS` | `launch.php` sonrası Adminer'da gezinilebilecek pencere (sn). Varsayılan 1800. |

Ayrıca host-api tarafında (`.env`):

| Değişken | Açıklama |
| --- | --- |
| `ADMINER_URL` | Bu konteynerin herkese açık adresi (ör. `https://db.deployvera.com`). Boşsa `POST /database-connections/:id/session` 503 `ADMINER_NOT_CONFIGURED` döner. |
| `DB_ADMIN_TICKET_TTL_SECONDS` | Biletin Redis'te ne kadar süre geçerli kalacağı (sn). Varsayılan 45 — kullanıcı tıkladıktan hemen sonra tüketilir, uzun tutmaya gerek yok. |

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

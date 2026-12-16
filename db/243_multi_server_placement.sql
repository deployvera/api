-- Çoklu sunucu hazırlığı (docs/ops/MULTI_SERVER.md).
-- services.coolify_server_uuid: hizmetin bütün kaynaklarının (uygulama, DB, özel ağ, cgroup) bulunduğu
-- Coolify sunucusu. NULL = varsayılan sunucu (COOLIFY_SERVER_UUID); bugüne kadarki hizmetlerin hepsi
-- orada olduğu için geri doldurma yok. Yalnız proje ilk açılırken yazılır.
-- account_domains.edge_host: yeni hesap alan adlarının joker CNAME hedefi (<hex>.edge.<taban>).
-- *.<taban> jokeriyle bugün aynı IP'ye çözülür; sonra alan adı başına başka sunucuya çevrilebilir.
-- NULL = eski ortak edge hedefi; müşterinin mevcut kaydı geçerli kalır.
-- Yeni sütunlar tablo düzeyindeki mevcut GRANT ve RLS ilkelerinin kapsamındadır.

ALTER TABLE services ADD COLUMN IF NOT EXISTS coolify_server_uuid text;
ALTER TABLE account_domains ADD COLUMN IF NOT EXISTS edge_host text;

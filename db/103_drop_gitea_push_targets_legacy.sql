-- 101 ve 074 tarafından oluşturulan iki argümanlı sürüm, 102'deki Internal modu
-- kuralını atlar. Çağrılmaz; güncel 3 argümanlı sürüm dışında yetki yolu bırakmamak için kaldırılır.
DROP FUNCTION IF EXISTS gitea_push_deployment_targets(TEXT, TEXT);

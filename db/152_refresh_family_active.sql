-- 152 — Refresh token yarış penceresi, iptal edilmiş aileye access token üretmesin.
--
-- Denetim: auth/refresh-race-grace-ignores-family-revocation. Rotasyonla düşmüş
-- eski jeton 30 sn içinde "sekme yarışı" sayılıp access token alıyordu; çıkış
-- (auth_refresh_revoke) ya da şifre sıfırlama (auth_refresh_revoke_user) yalnız
-- AKTİF satırları iptal ettiği için ROTATED satırı bu iptali görmüyordu.
--
-- Bu fonksiyon yalnız okur: ailede hâlâ iptal edilmemiş ve süresi dolmamış bir
-- jeton var mı? Yarış dalı yalnız o zaman erişim jetonu verir. Tamamı idempotenttir.
--
-- Geri almak: DROP FUNCTION IF EXISTS auth_refresh_family_active(uuid);

CREATE OR REPLACE FUNCTION auth_refresh_family_active(p_family_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM refresh_tokens
        WHERE family_id = p_family_id
          AND revoked_at IS NULL
          AND expires_at > NOW()
    );
$$;

REVOKE ALL ON FUNCTION auth_refresh_family_active(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_refresh_family_active(uuid) TO hosting_app;

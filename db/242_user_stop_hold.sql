-- 242 — Kullanıcının (ya da yöneticinin) elle durdurduğu uygulama bilinçli bir duraklamadır.
-- Bayrak açıkken: push'lar derlenmez (son commit "bekliyor" olarak saklanır), sağlık uyarısı/oto-onarım çalışmaz,
-- panel "Durduruldu" gösterir. Başlat bayrağı kaldırır ve bekleyen commit varsa onu derler (src/lib/user-stop.js).
ALTER TABLE deployments
  ADD COLUMN IF NOT EXISTS stopped_by_user_at timestamptz,
  ADD COLUMN IF NOT EXISTS pending_commit text,
  ADD COLUMN IF NOT EXISTS pending_commit_at timestamptz;

-- Webhook yolu kullanıcı bağlamı olmadan çalışır: yalnız durdurulmuş uygulamanın bekleyen commit'ini yazar.
CREATE OR REPLACE FUNCTION hold_push_for_stopped_deployment(p_app_uuid text, p_commit text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE deployments
     SET pending_commit = CASE WHEN p_commit ~ '^[0-9a-fA-F]{7,40}$' THEN lower(p_commit) ELSE pending_commit END,
         pending_commit_at = now()
   WHERE coolify_app_uuid = p_app_uuid AND stopped_by_user_at IS NOT NULL;
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION hold_push_for_stopped_deployment(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hold_push_for_stopped_deployment(text, text) TO hosting_app;

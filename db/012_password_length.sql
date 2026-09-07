-- Rol bazlı asgari şifre uzunluğu için yardımcı.
--
-- Sıfırlama akışında sorun şu: jetonun sahibini öğrenmenin tek yolu
-- auth_reset_claim, o da jetonu HARCIYOR. Kısa şifre yüzünden jeton
-- yanıyor olsaydı kullanıcı her denemede yeni bağlantı istemek zorunda
-- kalırdı. Bu yüzden harcamayan bir bakış gerekiyor.

CREATE OR REPLACE FUNCTION auth_reset_peek(p_token_hash text)
RETURNS TABLE (user_id uuid, role text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.role::text
    FROM password_resets pr
    JOIN users u ON u.id = pr.user_id
    WHERE pr.token_hash = p_token_hash
      AND pr.used_at IS NULL
      AND pr.expires_at > NOW();
$$;

REVOKE ALL ON FUNCTION auth_reset_peek(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_reset_peek(text) TO hosting_app;

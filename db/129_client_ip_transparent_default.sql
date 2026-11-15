-- Ürün kararı (2026-11-10): müşteri konteynerleri HTTPS ziyaretçisinin gerçek
-- IP'sini varsayılan olarak bağlantının kaynak adresinde görür. Yeni dağıtımlar
-- TRANSPARENT başlar; mevcutlar canlıda gruplar hâlinde geçirildi ve burada
-- kayıt altına alınır. Uygun olmayan kaynaklar (Compose, PRIVATE, durmuş)
-- uzlaştırıcıda zaten atlanır; geri dönüş:
--   UPDATE deployments SET client_ip_mode = 'HEADER';

ALTER TABLE deployments ALTER COLUMN client_ip_mode SET DEFAULT 'TRANSPARENT';

-- Uygulama rolü sütunu sonradan değiştiremez (yalnız SECURITY DEFINER ayarlayıcı).
-- Ekleme sırasında platform varsayılanı (TRANSPARENT) veya HEADER kabul edilir;
-- CHECK kısıtı başka değeri zaten reddeder.
CREATE OR REPLACE FUNCTION deployments_client_ip_mode_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp
AS $$
BEGIN
    IF current_user = 'hosting_app' AND TG_OP = 'UPDATE'
       AND NEW.client_ip_mode IS DISTINCT FROM OLD.client_ip_mode THEN
        RAISE EXCEPTION 'CLIENT_IP_MODE_DIRECT_WRITE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

UPDATE deployments SET client_ip_mode = 'TRANSPARENT' WHERE client_ip_mode = 'HEADER';

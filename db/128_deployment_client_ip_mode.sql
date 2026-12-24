-- Şeffaf web istemci IP'si (Aşama 2): dağıtım başına isteğe bağlı mod.
--   HEADER      (varsayılan) bugünkü yol: Traefik → konteyner; istemci IP'si
--               yalnız X-Forwarded-For / X-Real-IP header'ında.
--   TRANSPARENT Traefik → host'taki şeffaf HAProxy → konteyner; konteyner
--               istemci IP'sini bağlantının kaynak adresinde görür.
-- Host uzlaştırıcısı (scripts/ops/service-web-client-ip-reconciler.sh) yalnız
-- TRANSPARENT satırları okur; bir hata yalnız bu uygulamaları etkiler.
--
-- Yazma yalnız SECURITY DEFINER deployment_client_ip_mode_set ile yapılır.
-- hosting_app'in deployments üzerindeki genel UPDATE yetkisi bu sütunu
-- değiştiremesin diye tetikleyici korur.
--
-- Hepsini geri almak (owner rolüyle):
--   UPDATE deployments SET client_ip_mode = 'HEADER' WHERE client_ip_mode = 'TRANSPARENT';

ALTER TABLE deployments ADD COLUMN IF NOT EXISTS client_ip_mode text NOT NULL DEFAULT 'HEADER';
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployments_client_ip_mode_check') THEN
        ALTER TABLE deployments ADD CONSTRAINT deployments_client_ip_mode_check
            CHECK (client_ip_mode IN ('HEADER', 'TRANSPARENT'));
    END IF;
END $$;

-- Uzlaştırıcı her 15 sn'de yalnız bu küçük kümeyi okur.
CREATE INDEX IF NOT EXISTS deployments_client_ip_transparent_idx
    ON deployments (id) WHERE client_ip_mode = 'TRANSPARENT';

-- Uygulama rolü sütunu doğrudan değiştiremez veya TRANSPARENT ile ekleyemez.
CREATE OR REPLACE FUNCTION deployments_client_ip_mode_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp
AS $$
BEGIN
    IF current_user = 'hosting_app' AND (
        (TG_OP = 'INSERT' AND NEW.client_ip_mode <> 'HEADER')
        OR (TG_OP = 'UPDATE' AND NEW.client_ip_mode IS DISTINCT FROM OLD.client_ip_mode)
    ) THEN
        RAISE EXCEPTION 'CLIENT_IP_MODE_DIRECT_WRITE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployments_client_ip_mode_guard ON deployments;
CREATE TRIGGER deployments_client_ip_mode_guard
    BEFORE INSERT OR UPDATE OF client_ip_mode ON deployments
    FOR EACH ROW EXECUTE FUNCTION deployments_client_ip_mode_guard();

-- Erişim: hizmet sahibi, dağıtım sahibi veya etkin ortak yönetici
-- (public_port_actor_allowed, migration 127). HEADER'a dönüş askıdaki
-- hizmette de serbesttir; TRANSPARENT yalnız etkin, genel, tek konteynerli
-- uygulamalarda açılır.
CREATE OR REPLACE FUNCTION deployment_client_ip_mode_set(p_deployment_id uuid, p_mode text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
    dep record;
BEGIN
    IF p_mode IS NULL OR p_mode NOT IN ('HEADER', 'TRANSPARENT') THEN
        RAISE EXCEPTION 'CLIENT_IP_MODE_INVALID' USING ERRCODE = '22023';
    END IF;
    IF NOT public_port_actor_allowed(p_deployment_id) THEN
        RAISE EXCEPTION 'CLIENT_IP_MODE_NOT_FOUND' USING ERRCODE = '42501';
    END IF;

    SELECT d.client_ip_mode, d.exposure, d.build_pack, s.status AS service_status,
           COALESCE(d.coolify_resource_kind, 'APPLICATION') AS kind
    INTO dep
    FROM deployments d JOIN services s ON s.id = d.service_id
    WHERE d.id = p_deployment_id
    FOR UPDATE OF d;

    IF p_mode = 'TRANSPARENT' THEN
        -- Compose uygulamaları tek bir coolify konteyneriyle eşleşmez.
        IF dep.kind <> 'APPLICATION' OR dep.build_pack = 'dockercompose' THEN
            RAISE EXCEPTION 'CLIENT_IP_MODE_UNSUPPORTED' USING ERRCODE = '22023';
        END IF;
        IF dep.exposure <> 'PUBLIC' THEN
            RAISE EXCEPTION 'CLIENT_IP_MODE_PRIVATE' USING ERRCODE = '22023';
        END IF;
        IF dep.service_status NOT IN ('ACTIVE', 'CANCELLED') THEN
            RAISE EXCEPTION 'CLIENT_IP_MODE_SERVICE_INACTIVE' USING ERRCODE = '22023';
        END IF;
    END IF;

    IF dep.client_ip_mode IS DISTINCT FROM p_mode THEN
        UPDATE deployments SET client_ip_mode = p_mode, updated_at = now() WHERE id = p_deployment_id;
    END IF;
    RETURN p_mode;
END;
$$;

REVOKE ALL ON FUNCTION deployments_client_ip_mode_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION deployment_client_ip_mode_set(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_client_ip_mode_set(uuid, text) TO hosting_app;

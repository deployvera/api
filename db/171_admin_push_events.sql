BEGIN;
-- Telefon bildirimleri: yeni yayın (LIVE) olayı, yalnızca müşteri yanıtları ve
-- cihaz başına olay türü kapatma. Kuyruk satırında yalnızca tür ve kayıt kimliği
-- tutulur; başlık/özet metni gönderim anında admin_push_event_detail() ile okunur.

ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS push_muted_kinds text[] NOT NULL DEFAULT '{}';

ALTER TABLE admin_mobile_push_queue DROP CONSTRAINT IF EXISTS admin_mobile_push_queue_kind_check;
ALTER TABLE admin_mobile_push_queue ADD CONSTRAINT admin_mobile_push_queue_kind_check
  CHECK (kind IN ('CUSTOMER_CREATED','TICKET_CREATED','TICKET_REPLY','DEPLOYMENT_FAILED','DEPLOYMENT_LIVE','TEST'));

CREATE OR REPLACE FUNCTION queue_admin_mobile_push() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE event_kind text; target uuid;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    IF NEW.role = 'admin' THEN RETURN NEW; END IF;
    event_kind := 'CUSTOMER_CREATED'; target := NEW.id;
  ELSIF TG_TABLE_NAME = 'tickets' THEN
    event_kind := 'TICKET_CREATED'; target := NEW.id;
  ELSIF TG_TABLE_NAME = 'ticket_messages' THEN
    -- Yalnızca müşteri yanıtları bildirilir; destek ekibinin kendi yanıtı ve
    -- ilk mesaj (TICKET_CREATED ile zaten bildirilir) atlanır.
    IF NEW.sender_role IS DISTINCT FROM 'CUSTOMER' THEN RETURN NEW; END IF;
    IF NOT EXISTS (SELECT 1 FROM ticket_messages WHERE ticket_id = NEW.ticket_id AND id <> NEW.id) THEN RETURN NEW; END IF;
    event_kind := 'TICKET_REPLY'; target := NEW.ticket_id;
  ELSIF TG_TABLE_NAME = 'deployments' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
    IF NEW.status = 'FAILED' THEN event_kind := 'DEPLOYMENT_FAILED';
    ELSIF NEW.status = 'LIVE' THEN event_kind := 'DEPLOYMENT_LIVE';
    ELSE RETURN NEW; END IF;
    target := NEW.id;
  END IF;
  IF event_kind IS NULL THEN RETURN NEW; END IF;
  INSERT INTO admin_mobile_push_queue(device_id, kind, target_id)
    SELECT d.id, event_kind, target FROM admin_mobile_devices d JOIN users u ON u.id = d.admin_id
    WHERE d.revoked_at IS NULL AND d.push_token IS NOT NULL AND u.role = 'admin' AND u.status = 'ACTIVE'
      AND NOT (event_kind = ANY (d.push_muted_kinds));
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS mobile_push_failure ON deployments;
CREATE TRIGGER mobile_push_deployment AFTER UPDATE OF status ON deployments FOR EACH ROW EXECUTE FUNCTION queue_admin_mobile_push();

-- Bildirim özeti: yalnızca konu, kategori, proje adı ve talep numarası. E-posta,
-- mesaj gövdesi ve ortam değişkenleri döndürülmez. RLS'i aşmak için SECURITY DEFINER.
CREATE FUNCTION admin_push_event_detail(p_kind text, p_target uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN p_kind IN ('TICKET_CREATED','TICKET_REPLY') THEN
      (SELECT jsonb_build_object('number', t.number, 'department', t.department, 'subject', t.subject) FROM tickets t WHERE t.id = p_target)
    WHEN p_kind IN ('DEPLOYMENT_FAILED','DEPLOYMENT_LIVE') THEN
      (SELECT jsonb_build_object('name', d.name) FROM deployments d WHERE d.id = p_target)
    ELSE NULL
  END;
$$;
REVOKE ALL ON FUNCTION admin_push_event_detail(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_push_event_detail(text, uuid) TO hosting_app;
COMMIT;

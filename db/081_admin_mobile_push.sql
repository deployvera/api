BEGIN;
ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS push_token text;
ALTER TABLE admin_mobile_devices ADD COLUMN IF NOT EXISTS push_registered_at timestamptz;

-- Payloads contain only event kind and record ID, never customer/message content.
CREATE TABLE admin_mobile_push_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id uuid NOT NULL REFERENCES admin_mobile_devices(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('CUSTOMER_CREATED','TICKET_CREATED','TICKET_REPLY','DEPLOYMENT_FAILED','TEST')),
  target_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','ACCEPTED','DELIVERED','FAILED','CANCELLED')),
  receipt_id text,
  last_error text
);
CREATE INDEX admin_mobile_push_pending ON admin_mobile_push_queue(next_attempt_at)
  WHERE status IN ('QUEUED','ACCEPTED');
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_mobile_push_queue TO hosting_app;

CREATE FUNCTION queue_admin_mobile_push() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE event_kind text; target uuid;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    IF NEW.role = 'admin' THEN RETURN NEW; END IF;
    event_kind := 'CUSTOMER_CREATED'; target := NEW.id;
  ELSIF TG_TABLE_NAME = 'tickets' THEN
    event_kind := 'TICKET_CREATED'; target := NEW.id;
  ELSIF TG_TABLE_NAME = 'ticket_messages' THEN
    -- The first message belongs to TICKET_CREATED; do not notify twice.
    IF NOT EXISTS (SELECT 1 FROM ticket_messages WHERE ticket_id = NEW.ticket_id AND id <> NEW.id) THEN RETURN NEW; END IF;
    event_kind := 'TICKET_REPLY'; target := NEW.ticket_id;
  ELSIF TG_TABLE_NAME = 'deployments' THEN
    IF NEW.status <> 'FAILED' OR OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
    event_kind := 'DEPLOYMENT_FAILED'; target := NEW.id;
  END IF;
  INSERT INTO admin_mobile_push_queue(device_id, kind, target_id)
    SELECT d.id, event_kind, target FROM admin_mobile_devices d JOIN users u ON u.id = d.admin_id
    WHERE d.revoked_at IS NULL AND d.push_token IS NOT NULL AND u.role = 'admin' AND u.status = 'ACTIVE';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION queue_admin_mobile_push() FROM PUBLIC;
CREATE TRIGGER mobile_push_customer AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION queue_admin_mobile_push();
CREATE TRIGGER mobile_push_ticket AFTER INSERT ON tickets FOR EACH ROW EXECUTE FUNCTION queue_admin_mobile_push();
CREATE TRIGGER mobile_push_reply AFTER INSERT ON ticket_messages FOR EACH ROW EXECUTE FUNCTION queue_admin_mobile_push();
CREATE TRIGGER mobile_push_failure AFTER UPDATE OF status ON deployments FOR EACH ROW EXECUTE FUNCTION queue_admin_mobile_push();

CREATE FUNCTION admin_mobile_support_count() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*) FROM tickets WHERE status = 'WAITING_SUPPORT';
$$;
REVOKE ALL ON FUNCTION admin_mobile_support_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_mobile_support_count() TO hosting_app;
COMMIT;

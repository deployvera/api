BEGIN;
ALTER TABLE invoices ADD COLUMN billing_kind text NOT NULL DEFAULT 'INITIAL'
  CHECK (billing_kind IN ('INITIAL', 'RENEWAL'));
ALTER TABLE invoices ADD COLUMN overdue_reminded_at timestamptz;
ALTER TABLE payments DROP CONSTRAINT payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('PENDING','SUCCEEDED','FAILED','REFUNDED','VOIDED'));
ALTER TABLE payments ADD COLUMN voided_at timestamptz;
ALTER TABLE payments ADD COLUMN voided_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE payments ADD COLUMN voided_reason text;

UPDATE invoices i SET billing_kind = CASE
  WHEN s.is_trial OR s.started_at < i.issued_at - interval '1 second' THEN 'RENEWAL'
  ELSE 'INITIAL' END
FROM services s WHERE s.id = i.service_id;
-- Existing open invoices follow the same deadlines; paid history is preserved.
UPDATE invoices SET due_at = CASE WHEN billing_kind = 'INITIAL'
  THEN issued_at + interval '48 hours'
  ELSE COALESCE(period_start, issued_at) + interval '24 hours' END
WHERE status = 'UNPAID' AND service_id IS NOT NULL;

CREATE OR REPLACE FUNCTION invoice_create_for_service(
    p_service_id uuid,
    p_description text,
    p_unit_price numeric,
    p_tax_rate numeric DEFAULT 20,
    p_due_days integer DEFAULT 7,
    p_period_start timestamptz DEFAULT NULL,
    p_period_end timestamptz DEFAULT NULL
)
RETURNS SETOF invoices
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    svc RECORD;
    inv_id uuid;
    inv_number text;
    tax numeric(12,2);
BEGIN
    SELECT s.id, s.user_id, s.currency, s.started_at, s.is_trial INTO svc FROM services s WHERE s.id = p_service_id;
    IF svc.id IS NULL THEN
        RAISE EXCEPTION 'hizmet bulunamadı: %', p_service_id;
    END IF;

    tax := round(p_unit_price * p_tax_rate / 100, 2);
    inv_number := next_invoice_number();

    INSERT INTO invoices (
        user_id, service_id, number, status, currency,
        subtotal, tax_rate, tax_amount, total,
        period_start, period_end, due_at, billing_kind
    )
    VALUES (
        svc.user_id, svc.id, inv_number, 'UNPAID', COALESCE(svc.currency, 'TRY'),
        p_unit_price, p_tax_rate, tax, p_unit_price + tax,
        p_period_start, p_period_end,
        CASE WHEN svc.started_at IS NOT NULL OR svc.is_trial THEN
            COALESCE(p_period_start, NOW()) + interval '24 hours'
        ELSE NOW() + interval '48 hours' END,
        CASE WHEN svc.started_at IS NOT NULL OR svc.is_trial THEN 'RENEWAL' ELSE 'INITIAL' END
    )
    RETURNING invoices.id INTO inv_id;

    INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
    VALUES (inv_id, p_description, 1, p_unit_price, p_unit_price);

    RETURN QUERY SELECT * FROM invoices WHERE invoices.id = inv_id;
END;
$$;


CREATE OR REPLACE FUNCTION invoice_mark_paid(
    p_invoice_id uuid,
    p_method text DEFAULT 'MANUAL',
    p_provider text DEFAULT NULL,
    p_provider_ref text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    inv RECORD;
    account_role text;
    service_is_grant boolean;
BEGIN
    SELECT * INTO inv FROM invoices WHERE id = p_invoice_id FOR UPDATE;
    IF inv.id IS NULL THEN
        RAISE EXCEPTION 'fatura bulunamadı: %', p_invoice_id;
    END IF;

    IF inv.status <> 'UNPAID' THEN
        RETURN false;
    END IF;

    IF inv.total <= 0 THEN
        SELECT lower(u.role) INTO account_role FROM users u WHERE u.id = inv.user_id;
        service_is_grant := false;
        IF inv.service_id IS NOT NULL THEN
            SELECT s.is_complimentary_grant INTO service_is_grant
            FROM services s WHERE s.id = inv.service_id;
        END IF;
        IF account_role IS DISTINCT FROM 'admin' AND NOT COALESCE(service_is_grant, false) THEN
            RAISE EXCEPTION 'FREE_PAYMENT_FORBIDDEN';
        END IF;
    END IF;

    UPDATE invoices
    SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
    WHERE id = p_invoice_id;

    INSERT INTO payments (invoice_id, user_id, amount, currency, method, provider, provider_ref)
    VALUES (p_invoice_id, inv.user_id, inv.total, inv.currency, p_method, p_provider, p_provider_ref);

    IF inv.service_id IS NOT NULL THEN
        UPDATE services
        SET status = CASE WHEN EXISTS (SELECT 1 FROM invoices other WHERE other.service_id=inv.service_id AND other.id<>inv.id AND other.status='UNPAID' AND other.total>0 AND other.due_at<=NOW()) THEN 'SUSPENDED' ELSE 'ACTIVE' END,
            is_trial = false,
            started_at = COALESCE(started_at, NOW()),
            period_ends_at = GREATEST(inv.period_end, period_ends_at),
            updated_at = NOW()
        WHERE id = inv.service_id
          AND status IN ('PENDING', 'PROVISIONING', 'ACTIVE', 'SUSPENDED');
    END IF;

    RETURN true;
END;
$$;

-- Claim and change status under the invoice lock, shared with payment confirmation.
CREATE FUNCTION billing_expire_initial_orders()
RETURNS TABLE (id uuid, user_id uuid, invoice_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE inv invoices; changed uuid;
BEGIN
  FOR inv IN SELECT i.* FROM invoices i JOIN services s ON s.id=i.service_id
    WHERE i.status='UNPAID' AND i.billing_kind='INITIAL' AND i.total>0
      AND i.due_at<=NOW() AND s.status IN ('PENDING','PROVISIONING') AND s.started_at IS NULL
    ORDER BY i.id FOR UPDATE OF i
  LOOP
    UPDATE services s SET status='CANCELLED', updated_at=NOW()
      WHERE s.id=inv.service_id AND s.status IN ('PENDING','PROVISIONING') AND s.started_at IS NULL
      RETURNING s.id INTO changed;
    IF changed IS NOT NULL THEN
      UPDATE invoices SET status='CANCELLED', cancelled_at=NOW(), updated_at=NOW() WHERE invoices.id=inv.id;
      id:=inv.service_id; user_id:=inv.user_id; invoice_id:=inv.id; RETURN NEXT;
    END IF;
  END LOOP;
END $$;

-- due_at already includes the 24 hours after the previous period ends.
CREATE OR REPLACE FUNCTION billing_services_to_suspend(p_grace_days integer DEFAULT 7)
RETURNS TABLE (id uuid, user_id uuid, user_email text, invoice_id uuid, invoice_number text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
 SELECT DISTINCT ON (s.id) s.id,s.user_id,u.email::text,i.id,i.number::text
 FROM services s JOIN invoices i ON i.service_id=s.id JOIN users u ON u.id=s.user_id
 WHERE s.status='ACTIVE' AND s.is_trial IS NOT TRUE AND i.status='UNPAID'
   AND i.billing_kind='RENEWAL' AND i.total>0 AND i.due_at<=NOW()
 ORDER BY s.id,i.due_at;
$$;
CREATE OR REPLACE FUNCTION trial_services_to_suspend(p_grace_days integer DEFAULT 1)
RETURNS TABLE (id uuid, user_id uuid, user_email text, invoice_id uuid, invoice_number text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
 SELECT DISTINCT ON (s.id) s.id,s.user_id,u.email::text,i.id,i.number::text
 FROM services s JOIN invoices i ON i.service_id=s.id JOIN users u ON u.id=s.user_id
 WHERE s.status='ACTIVE' AND s.is_trial IS TRUE AND i.status='UNPAID'
   AND i.total>0 AND i.due_at<=NOW() ORDER BY s.id,i.due_at;
$$;
CREATE OR REPLACE FUNCTION billing_invoices_overdue_unreminded(p_within_hours integer DEFAULT 24)
RETURNS TABLE (id uuid, number text, user_id uuid, user_email text, service_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
 SELECT i.id,i.number::text,i.user_id,u.email::text,i.service_id
 FROM invoices i JOIN users u ON u.id=i.user_id
 WHERE i.status='UNPAID' AND i.billing_kind='RENEWAL' AND i.total>0
   AND i.due_at<=NOW() AND i.overdue_reminded_at IS NULL;
$$;
CREATE FUNCTION billing_mark_overdue_reminded(p_invoice_id uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
 UPDATE invoices SET overdue_reminded_at=NOW() WHERE id=p_invoice_id;
$$;

-- Recheck under the same lock as invoice_mark_paid: a concurrent payment wins safely.
CREATE FUNCTION billing_suspend_invoice(p_invoice_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE inv invoices; changed uuid;
BEGIN
 SELECT * INTO inv FROM invoices WHERE id=p_invoice_id FOR UPDATE;
 IF inv.status IS DISTINCT FROM 'UNPAID' OR inv.due_at>NOW() OR inv.total<=0 THEN RETURN false; END IF;
 UPDATE services SET status='SUSPENDED',updated_at=NOW()
 WHERE services.id=inv.service_id AND status='ACTIVE' RETURNING services.id INTO changed;
 RETURN changed IS NOT NULL;
END $$;

CREATE FUNCTION admin_mark_invoice_unpaid(p_admin_id uuid,p_invoice_id uuid,p_reason text)
RETURNS invoices LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE inv invoices; later_paid boolean;
BEGIN
 IF lower(COALESCE((SELECT role FROM users WHERE id=p_admin_id),''))<>'admin' THEN RAISE EXCEPTION 'ADMIN_REQUIRED'; END IF;
 IF length(trim(COALESCE(p_reason,'')))<3 OR length(trim(p_reason))>500 THEN RAISE EXCEPTION 'INVALID_PAYMENT_REASON'; END IF;
 SELECT * INTO inv FROM invoices WHERE id=p_invoice_id FOR UPDATE;
 IF inv.status IS DISTINCT FROM 'PAID' OR inv.total<=0 THEN RAISE EXCEPTION 'INVOICE_NOT_PAID'; END IF;
 IF NOT EXISTS (SELECT 1 FROM payments WHERE invoice_id=inv.id AND status='SUCCEEDED' AND method='BANK_TRANSFER' AND provider='ADMIN_MANUAL')
 OR EXISTS (SELECT 1 FROM payments WHERE invoice_id=inv.id AND status='SUCCEEDED' AND (method<>'BANK_TRANSFER' OR provider IS DISTINCT FROM 'ADMIN_MANUAL'))
 THEN RAISE EXCEPTION 'MANUAL_PAYMENT_REQUIRED'; END IF;
 UPDATE payments SET status='VOIDED',voided_at=NOW(),voided_by=p_admin_id,voided_reason=trim(p_reason)
 WHERE invoice_id=inv.id AND status='SUCCEEDED';
 UPDATE invoices SET status='UNPAID',paid_at=NULL,overdue_reminded_at=NULL,updated_at=NOW()
 WHERE id=inv.id RETURNING * INTO inv;
 IF inv.service_id IS NOT NULL THEN
   SELECT EXISTS(SELECT 1 FROM invoices WHERE service_id=inv.service_id AND id<>inv.id
     AND status='PAID' AND period_end>inv.period_end) INTO later_paid;
   UPDATE services SET
     status=CASE WHEN inv.billing_kind='INITIAL' AND NOT later_paid THEN 'PENDING'
       WHEN inv.due_at<=NOW() THEN 'SUSPENDED' ELSE status END,
     started_at=CASE WHEN inv.billing_kind='INITIAL' AND NOT later_paid THEN NULL ELSE started_at END,
     period_ends_at=CASE WHEN NOT later_paid AND period_ends_at=inv.period_end
       THEN CASE WHEN inv.billing_kind='INITIAL' THEN NULL ELSE inv.period_start END ELSE period_ends_at END,
     updated_at=NOW()
   WHERE id=inv.service_id AND status IN ('ACTIVE','SUSPENDED','PENDING','PROVISIONING');
 END IF;
 RETURN inv;
END $$;
REVOKE ALL ON FUNCTION billing_expire_initial_orders(),billing_mark_overdue_reminded(uuid),billing_suspend_invoice(uuid),admin_mark_invoice_unpaid(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_expire_initial_orders(),billing_mark_overdue_reminded(uuid),billing_suspend_invoice(uuid),admin_mark_invoice_unpaid(uuid,uuid,text) TO hosting_app;
CREATE FUNCTION billing_resources_to_stop()
RETURNS TABLE(id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT s.id,s.user_id FROM services s
 WHERE ((s.status='SUSPENDED' AND EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()))
   OR (s.status='CANCELLED' AND EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.billing_kind='INITIAL' AND i.status='CANCELLED'))
   OR (s.status='PENDING' AND EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID')))
 AND (EXISTS(SELECT 1 FROM deployments d WHERE d.service_id=s.id AND d.status NOT IN ('STOPPED','FAILED'))
   OR EXISTS(SELECT 1 FROM managed_databases m WHERE m.service_id=s.id AND m.status<>'STOPPED'));
$$;
REVOKE ALL ON FUNCTION billing_resources_to_stop() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_resources_to_stop() TO hosting_app;
COMMIT;

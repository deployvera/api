-- Retry standalone database stops after expiry even if the first provider call failed.
CREATE OR REPLACE FUNCTION complimentary_services_expired()
RETURNS TABLE (id uuid, user_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.user_id FROM services s
    WHERE (s.status = 'ACTIVE' OR (s.status = 'SUSPENDED' AND EXISTS (
      SELECT 1 FROM managed_databases m WHERE m.service_id = s.id AND m.status <> 'STOPPED'
    )))
      AND s.is_complimentary_grant IS TRUE
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() - CASE
          WHEN EXISTS (SELECT 1 FROM design_partner_pilots dp WHERE dp.service_id = s.id)
          THEN interval '0 days' ELSE interval '1 day' END;
$$;

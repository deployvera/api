-- 235 — billing_services_due: restore the complimentary-grant exclusion dropped by 155.
--
-- 050 excluded `is_complimentary_grant` services from renewal invoicing so an expiring
-- grant is suspended by complimentary_services_expired() instead of being renewed.
-- 155 (Paddle) dropped and recreated the function with only the PADDLE filter, which
-- silently lost that exclusion: an expiring complimentary grant would get a renewal
-- invoice. This recreates the 155 definition unchanged (signature, SECURITY DEFINER,
-- search_path, grants, status/PADDLE/period/NOT EXISTS filters) plus the 050 filter.
-- Signature is unchanged, so CREATE OR REPLACE is idempotent and keeps existing grants.
--
-- Audit of the other billing selectors touched by 155 and later: billing_services_to_suspend
-- (155 adds only the PADDLE filter on top of 086; trial/RENEWAL/total>0/due_at kept),
-- complimentary_services_expired (083) and complimentary_service_reminders_due (050) were
-- not redefined after their last version, so nothing else was dropped.
CREATE OR REPLACE FUNCTION billing_services_due(p_lead_days integer DEFAULT 3)
RETURNS TABLE (
    id uuid, user_id uuid, user_email text, plan_id text, label text,
    billing_cycle text, unit_price numeric, currency text, period_ends_at timestamptz,
    is_trial boolean
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT s.id, s.user_id, u.email::text, s.plan_id::text, s.label::text,
           s.billing_cycle::text, s.unit_price, s.currency::text, s.period_ends_at,
           s.is_trial
    FROM services s
    JOIN users u ON u.id = s.user_id
    WHERE s.status = 'ACTIVE'
      AND s.is_complimentary_grant IS NOT TRUE
      AND s.payment_provider <> 'PADDLE'
      AND s.period_ends_at IS NOT NULL
      AND s.period_ends_at <= NOW() + (GREATEST(p_lead_days, 0) || ' days')::interval
      AND NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.service_id = s.id AND i.period_start = s.period_ends_at
      );
$$;

REVOKE ALL ON FUNCTION billing_services_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_services_due(integer) TO hosting_app;

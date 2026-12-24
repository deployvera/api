
UPDATE plans AS p
SET name               = v.name::jsonb,
    app_quota          = COALESCE(v.apps, p.app_quota),
    active             = true,
    monthly_price      = v.try_monthly,
    yearly_price       = v.try_yearly_eq,
    yearly_total       = v.try_yearly_total,
    monthly_price_usd  = v.usd_monthly,
    yearly_price_usd   = v.usd_yearly_eq,
    yearly_total_usd   = v.usd_yearly_total,
    monthly_price_eur  = v.eur_monthly,
    yearly_price_eur   = v.eur_yearly_eq,
    yearly_total_eur   = v.eur_yearly_total,
    updated_at         = NOW()
FROM (VALUES
    ('container-basic',
     '{"tr":"Studio","en":"Studio","de":"Studio","fr":"Studio","zh":"Studio"}', NULL::int,
     790.00, 658.33, 7900.00, 29.00, 24.17, 290.00, 27.00, 22.50, 270.00),
    ('container-standard',
     '{"tr":"Agency","en":"Agency","de":"Agency","fr":"Agency","zh":"Agency"}', 10,
     2690.00, 2241.67, 26900.00, 99.00, 82.50, 990.00, 92.00, 76.67, 920.00)
) AS v(id, name, apps, try_monthly, try_yearly_eq, try_yearly_total,
       usd_monthly, usd_yearly_eq, usd_yearly_total, eur_monthly, eur_yearly_eq, eur_yearly_total)
WHERE p.id = v.id;

UPDATE plans SET active = false, updated_at = NOW() WHERE id = 'container-pro';

CREATE OR REPLACE FUNCTION claim_founder_discount(p_user_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    existing numeric(5,2);
BEGIN
    SELECT founder_discount_percent INTO existing
    FROM users WHERE id = p_user_id;
    IF existing IS NULL THEN
        RAISE EXCEPTION 'kullanıcı bulunamadı: %', p_user_id;
    END IF;
    RETURN existing;
END;
$$;

CREATE OR REPLACE FUNCTION founder_offer_status()
RETURNS TABLE(total integer, claimed integer, remaining integer, discount_percent numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT 10,
           count(*)::integer,
           0,
           0::numeric
    FROM users
    WHERE founder_discount_percent > 0;
$$;

REVOKE ALL ON FUNCTION claim_founder_discount(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION founder_offer_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_founder_discount(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION founder_offer_status() TO hosting_app;

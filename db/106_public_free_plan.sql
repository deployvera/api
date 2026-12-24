-- Public freemium is separate from administrator complimentary invoices.
INSERT INTO plans (id, category, kind, name, monthly_price, yearly_price,
                   monthly_price_usd, yearly_price_usd, currency,
                   cpu_limit, memory_mb, disk_gb, app_quota, sort_order, active, trial_days)
VALUES ('container-free', 'container', 'CONTAINER',
        '{"tr":"Konteyner Ücretsiz","en":"Container Free","zh":"免费容器","de":"Container Kostenlos","fr":"Conteneur Gratuit"}'::jsonb,
        0, 0, 0, 0, 'TRY', 2, 4096, 10, 3, -10, true, NULL)
ON CONFLICT (id) DO UPDATE SET
 name=EXCLUDED.name, monthly_price=0, yearly_price=0,
 monthly_price_usd=0, yearly_price_usd=0, cpu_limit=2,
 memory_mb=4096, disk_gb=10, app_quota=3, active=true, trial_days=NULL;

-- Retire the smaller paid starter for new purchases; historical services remain intact.
UPDATE plans SET active=false,trial_days=NULL,updated_at=NOW() WHERE id='container-basic';
UPDATE plans SET cpu_limit=3,memory_mb=6144,disk_gb=15,app_quota=6,trial_days=NULL,updated_at=NOW()
WHERE id='container-standard';
-- Existing custom/admin entitlements are never reduced.
UPDATE services SET app_quota=GREATEST(app_quota,6),updated_at=NOW()
WHERE plan_id='container-standard';

CREATE UNIQUE INDEX IF NOT EXISTS services_one_public_free_per_account
ON services(user_id) WHERE plan_id='container-free' AND status <> 'TERMINATED';

CREATE OR REPLACE FUNCTION public_free_service_create(p_label text DEFAULT NULL)
RETURNS SETOF services LANGUAGE plpgsql SECURITY DEFINER
SET search_path=public,pg_temp AS $$
DECLARE actor uuid; account users%ROWTYPE; plan plans%ROWTYPE; existing services%ROWTYPE;
BEGIN
 actor := NULLIF(current_setting('app.user_id', true), '')::uuid;
 IF actor IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
 SELECT * INTO account FROM users WHERE id=actor FOR UPDATE;
 IF account.id IS NULL OR account.status <> 'ACTIVE' OR account.email_verified IS NOT TRUE THEN
  RAISE EXCEPTION 'FREE_EMAIL_REQUIRED';
 END IF;
 SELECT * INTO existing FROM services WHERE user_id=actor AND plan_id='container-free' AND status<>'TERMINATED' LIMIT 1;
 IF existing.id IS NOT NULL THEN RETURN NEXT existing; RETURN; END IF;
 SELECT * INTO plan FROM plans WHERE id='container-free' AND active AND monthly_price=0 AND yearly_price=0;
 IF plan.id IS NULL THEN RAISE EXCEPTION 'FREE_PLAN_UNAVAILABLE'; END IF;
 IF length(COALESCE(p_label,''))>120 THEN RAISE EXCEPTION 'INVALID_LABEL'; END IF;
 RETURN QUERY INSERT INTO services(user_id,plan_id,label,status,billing_cycle,unit_price,currency,
  cpu_limit,memory_mb,disk_gb,app_quota,started_at,period_ends_at,is_trial)
 VALUES(actor,plan.id,NULLIF(trim(p_label),''),'ACTIVE','MONTHLY',0,
  CASE WHEN upper(COALESCE(account.country,'')) IN ('TR','TURKEY','TÜRKİYE') THEN 'TRY' ELSE 'USD' END,
  plan.cpu_limit,plan.memory_mb,plan.disk_gb,plan.app_quota,NOW(),NULL,false) RETURNING *;
END $$;
REVOKE ALL ON FUNCTION public_free_service_create(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_free_service_create(text) TO hosting_app;

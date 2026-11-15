UPDATE plans p SET
 monthly_price=v.try_monthly,yearly_price=v.try_yearly,
 monthly_price_usd=v.usd_monthly,yearly_price_usd=v.usd_yearly,
 monthly_price_eur=v.eur_monthly,yearly_price_eur=v.eur_yearly,updated_at=NOW()
FROM (VALUES
 ('container-basic',     249.00,  199.00,  7.00,  5.60,  6.50,  5.20),
 ('container-standard',  699.00,  559.00, 15.00, 12.00, 14.00, 11.20),
 ('container-pro',      1499.00, 1199.00, 35.00, 28.00, 32.00, 25.60))
 AS v(id,try_monthly,try_yearly,usd_monthly,usd_yearly,eur_monthly,eur_yearly)
WHERE p.id=v.id;

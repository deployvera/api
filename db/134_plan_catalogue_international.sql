UPDATE plans p SET
 monthly_price=v.try_monthly,yearly_price=v.try_yearly,
 monthly_price_usd=v.usd_monthly,yearly_price_usd=v.usd_yearly,
 monthly_price_eur=v.eur_monthly,yearly_price_eur=v.eur_yearly,updated_at=NOW()
FROM (VALUES
 ('container-basic',     349.00,  299.00,  9.00,  7.50,  9.00,  7.50),
 ('container-standard',  749.00,  629.00, 19.00, 16.00, 19.00, 16.00),
 ('container-pro',      1499.00, 1249.00, 39.00, 32.50, 39.00, 32.50))
 AS v(id,try_monthly,try_yearly,usd_monthly,usd_yearly,eur_monthly,eur_yearly)
WHERE p.id=v.id;

-- Fixed list prices rounded to the nearest 0.50 from the latest published TCMB
-- 2026-10-27 ForexSelling: USD/TRY49.7892, EUR/TRY55.5241.
-- Reference: https://www.tcmb.gov.tr/kurlar/202610/27102026.xml
-- No browser-controlled FX or amount. Existing service/invoice snapshots stay unchanged.
UPDATE plans p SET monthly_price_usd=v.usd_monthly,
 yearly_price_usd=v.usd_yearly,
 monthly_price_eur=v.eur_monthly,
 yearly_price_eur=v.eur_yearly,updated_at=NOW()
FROM (VALUES ('container-basic',4.00,3.50,3.50,3.00),('container-standard',7.00,6.00,6.50,5.50),('container-pro',12.00,10.00,11.00,9.00)) AS v(id,usd_monthly,usd_yearly,eur_monthly,eur_yearly) WHERE p.id=v.id;

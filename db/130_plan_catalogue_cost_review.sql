UPDATE plans p SET cpu_limit=v.cpu,memory_mb=v.memory_mb,disk_gb=v.disk_gb,app_quota=v.apps,
 monthly_price=v.try_monthly,yearly_price=v.try_yearly,
 monthly_price_usd=v.usd_monthly,yearly_price_usd=v.usd_yearly,
 monthly_price_eur=v.eur_monthly,yearly_price_eur=v.eur_yearly,updated_at=NOW()
FROM (VALUES
 ('container-free',    0.5, 512, 2, 1,   0.00,   0.00, 0.00, 0.00, 0.00, 0.00),
 ('container-basic',   1,  1024, 5, 3, 349.00, 299.00, 7.00, 6.00, 7.00, 6.00),
 ('container-standard',2,  2048,10, 6, 749.00, 629.00,15.00,12.50,15.00,12.50),
 ('container-pro',     4,  4096,20,10,1449.00,1199.00,29.00,24.00,29.00,24.00))
 AS v(id,cpu,memory_mb,disk_gb,apps,try_monthly,try_yearly,usd_monthly,usd_yearly,eur_monthly,eur_yearly)
WHERE p.id=v.id;

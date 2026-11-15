UPDATE plans p SET monthly_price=v.monthly,yearly_price=v.yearly,updated_at=NOW()
FROM (VALUES('container-basic',199.00,169.00),('container-standard',349.00,299.00),('container-pro',599.00,499.00))
 AS v(id,monthly,yearly) WHERE p.id=v.id;

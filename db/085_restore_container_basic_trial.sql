-- 085 — 30 günlük tasarım ortağı pilotu ile 14 günlük Starter denemesi
-- birbirinden bağımsız kampanyalardır; ikisi aynı anda sunulabilir.
UPDATE plans
SET trial_days = 14
WHERE id = 'container-basic' AND active IS TRUE;

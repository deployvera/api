-- 254 — Studio (container-basic) için yeni siparişlere 14 günlük deneme kapatılır.
--
-- Mevcut deneme hizmetleri (services.is_trial, period_ends_at) bu değişiklikten
-- etkilenmez; süreleri bitene kadar çalışır, dönem sonunda normal yenileme ve
-- askıya alma akışı (trial_services_to_suspend) onları yönetmeye devam eder.
-- NULL değer katalogdaki deneme düğmesini gizler; createTrialService de
-- trial_days = 14 şartı aradığı için API tarafında da yeni deneme açılmaz.
UPDATE plans
SET trial_days = NULL, updated_at = NOW()
WHERE id = 'container-basic';

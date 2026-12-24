UPDATE plans SET active = false, updated_at = NOW() WHERE id = 'container-free';
UPDATE plans SET active = true, trial_days = 14, updated_at = NOW() WHERE id = 'container-basic';

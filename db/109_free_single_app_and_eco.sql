-- New activations use the corrected single-app free tier. Existing services keep
-- their snapshotted entitlements, so no running application loses resources.
UPDATE plans SET cpu_limit=1,memory_mb=2048,disk_gb=10,app_quota=1,trial_days=NULL,updated_at=NOW()
WHERE id='container-free';
UPDATE plans SET active=true,cpu_limit=2,memory_mb=4096,disk_gb=10,app_quota=3,trial_days=NULL,
 name='{"tr":"Konteyner Eko","en":"Container Starter","de":"Container Einstieg","fr":"Conteneur Essentiel","zh":"容器入门版"}'::jsonb,
 updated_at=NOW() WHERE id='container-basic';

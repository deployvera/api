-- Eski kayıtlarda kaynak sağlayıcı etiketi depo adresiyle çelişebiliyor.
-- Bu durum GitHub deposu bağlı bir dağıtımda GitLab'a özel hata mesajı
-- gösterilmesine ve depo/dal ayarlarının yanlış kurallarla ele alınmasına
-- neden olur. URL sağlayıcının değişmez kaynağıdır; yalnız açıkça GitHub veya
-- GitLab adresi olan çelişkili kayıtları onarırız.
UPDATE deployments
SET source_provider = 'GITHUB',
    source_project_id = NULL,
    source_deploy_key_id = NULL,
    source_webhook_id = NULL,
    source_webhook_secret_hash = NULL,
    updated_at = NOW()
WHERE lower(COALESCE(repo_url, '')) LIKE 'https://github.com/%'
  AND source_provider <> 'GITHUB';

UPDATE deployments
SET source_provider = 'GITLAB',
    updated_at = NOW()
WHERE lower(COALESCE(repo_url, '')) LIKE 'https://gitlab.com/%'
  AND source_provider NOT IN ('GITLAB', 'CONNECTOR');

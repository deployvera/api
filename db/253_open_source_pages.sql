-- 253 — site_page_group(): açık kaynak programı ve eksik kalan rehber sayfaları (2026-12-16).
-- Panel (user-panel PR #22) yeni herkese açık sayfalar ekliyor: /tr/acik-kaynak, /{en,de,fr,zh}/open-source ve
-- bunların altındaki vaka çalışmaları (/<yol>/<slug>). Hepsi 'company' grubuna girer (güven sayfasıyla aynı yer).
-- Aynı fırsatta routes.ts'te olup bu listeye hiç eklenmemiş üç rehber 'guides' grubuna eklendi:
-- /zeabur-alternative, /tr/zeabur-alternatifi, /deno-deploy-alternative.
-- Gövde db/206'daki tanımın kopyasıdır; yalnız 'guides' ve 'company' kalıpları genişledi. Rapor fonksiyonu değişmedi.
-- Panelle birlikte yayınlanmalı; önce yayınlanırsa zararsızdır (yalnız henüz olmayan yolları tanır).
-- Geri almak: db/206'daki site_page_group tanımını yeniden uygulayın.

CREATE OR REPLACE FUNCTION site_page_group(p_path text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
    WITH n AS (
        SELECT lower(CASE WHEN length(btrim(COALESCE(p_path, ''))) > 1
                          THEN regexp_replace(btrim(p_path), '/+$', '')
                          ELSE btrim(COALESCE(p_path, '')) END) AS p
    )
    SELECT CASE
        WHEN p ~ '^/(tr|en|zh)?$' THEN 'home'
        WHEN p ~ '^/(login|register|verify-otp|forgot-password|reset-password)$' THEN 'signup'
        WHEN p ~ '^/(pricing|welcome|hosting|docker|vps|vds)$' THEN 'pricing'
        WHEN p ~ '^/(tr/)?blog(/[a-z0-9-]+)?$' THEN 'blog'
        WHEN p ~ '^/docs(/[a-z]{2})?(/[a-z0-9-]+)?$' THEN 'docs'
        WHEN p ~ '^/(tr/(docker-hosting|vercel-alternatifi|netlify-alternatifi|supabase-gecis|claude-code-ile-deploy|ucretsiz-docker-hosting|n8n-sunucu|ajanslar-icin|yapay-zeka-entegrasyonu|heroku-alternatifi|zeabur-alternatifi)|en/(docker-hosting|free-docker-hosting)|(de|fr|zh)/(netlify-alternative|supabase-migration|deploy-from-claude-code)|(de|fr|zh)/vercel-alternative|netlify-alternative|supabase-migration|deploy-from-claude-code|n8n-hosting|for-agencies|zeabur-alternative|deno-deploy-alternative|mcp-server-hosting|ai-integration|heroku-alternative|vercel-alternative|deployvera-paas|predictable-pricing-paas)$' THEN 'guides'
        WHEN p ~ '^/(about|contact|help|status|security|tools/compose-check|tr/guven|(en|de|fr|zh)/trust|(tr/acik-kaynak|(en|de|fr|zh)/open-source)(/[a-z0-9-]+)?)$' THEN 'company'
        WHEN p ~ '^/legal(/[a-z0-9-]+)?$' THEN 'legal'
        WHEN p ~ '^/(clientarea|client-panel|oauth/authorize|approve/[a-z0-9-]+)(/[a-z0-9/-]*)?$' THEN 'account'
        WHEN p ~ '^/(unsubscribe|newsletter/confirm)$' THEN 'email_links'
        ELSE NULL
    END FROM n;
$$;
REVOKE ALL ON FUNCTION site_page_group(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION site_page_group(text) TO hosting_app;

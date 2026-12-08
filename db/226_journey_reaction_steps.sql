-- 226 — Ürün yolculuğuna para ve sürtünme anları: upgrade_prompt, limit_warning, checkout, cancellation, friction.
-- Neden: giriş yapmış kullanıcının yükseltme önerisine, limit uyarısına, ödemeye, iptale ve sürtünmeye nasıl tepki verdiğini
-- ölçmek. Serbest metin yok: yalnız aşama + durum + süre. Yalnız 'measurement-2026-12-08' ve sonrası rızada kaydedilir
-- (uygulama katmanı sürümü doğrular); gizlilik metni aynı sürümle güncellendi.
-- Geri alma: bu kısıtı 089'daki 20 adımlı listeye geri çevir (önce yeni adımlı satırları sil).

DO $$
DECLARE c record;
BEGIN
    FOR c IN
        SELECT con.conname
        FROM pg_constraint con
        WHERE con.conrelid = 'product_journey_events'::regclass
          AND con.contype = 'c'
          AND pg_get_constraintdef(con.oid) LIKE '%first_live_deploy%'
    LOOP
        EXECUTE format('ALTER TABLE product_journey_events DROP CONSTRAINT %I', c.conname);
    END LOOP;
END $$;

ALTER TABLE product_journey_events ADD CONSTRAINT product_journey_events_step_check CHECK (step IN (
    'landing', 'pricing', 'registration', 'registration_submit',
    'email_verification', 'sign_in', 'dashboard', 'profile', 'order',
    'plan_selection', 'service_creation', 'invoice', 'payment',
    'source_connection', 'repository_selection', 'deployment_setup',
    'deployment_creation', 'build_start', 'first_live_deploy', 'return_visit',
    'upgrade_prompt', 'limit_warning', 'checkout', 'cancellation', 'friction'
));

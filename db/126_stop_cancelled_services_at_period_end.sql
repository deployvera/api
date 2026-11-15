-- Müşterinin iptal ettiği ücretli hizmet "dönem sonunda kapanır" sözüyle
-- CANCELLED yapılıyordu, fakat dönem bittiğinde kaynaklarını durduran bir
-- kural yoktu: 086'daki işlev yalnız ilk faturası da iptal edilmiş (hiç
-- ödenmemiş) siparişleri kapsıyordu. Sonuç: bir dönem ödeyip iptal eden
-- hizmetin konteynerleri ve veritabanları süresiz, faturasız çalışıyordu.
--
-- Yeni dal: CANCELLED bir hizmetin ödenmiş dönemi bittiyse (veya hiç dönemi
-- yoksa, ör. kalıcı ücretsiz hizmet) çalışan kaynakları durdurulur. Dönemi
-- henüz bitmemiş iptal edilmiş hizmete dokunulmaz; müşteri ödediği süreyi
-- kullanır. Kaynaklar silinmez, yalnız durdurulur.
BEGIN;
CREATE OR REPLACE FUNCTION billing_resources_to_stop()
RETURNS TABLE(id uuid,user_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=public,pg_temp AS $$
 SELECT s.id,s.user_id FROM services s
 WHERE ((s.status='SUSPENDED' AND EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID' AND i.total>0 AND i.due_at<=NOW()))
   OR (s.status='CANCELLED' AND EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.billing_kind='INITIAL' AND i.status='CANCELLED'))
   OR (s.status='CANCELLED' AND (s.period_ends_at IS NULL OR s.period_ends_at<=NOW()))
   OR (s.status='PENDING' AND EXISTS (SELECT 1 FROM invoices i WHERE i.service_id=s.id AND i.status='UNPAID')))
 AND (EXISTS(SELECT 1 FROM deployments d WHERE d.service_id=s.id AND d.status NOT IN ('STOPPED','FAILED'))
   OR EXISTS(SELECT 1 FROM managed_databases m WHERE m.service_id=s.id AND m.status<>'STOPPED'));
$$;
REVOKE ALL ON FUNCTION billing_resources_to_stop() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_resources_to_stop() TO hosting_app;
COMMIT;

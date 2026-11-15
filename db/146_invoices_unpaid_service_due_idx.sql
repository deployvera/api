-- Liste sorgularındaki "hizmetin vadesi geçmiş ödenmemiş faturası var mı" EXISTS
-- denetimi (service_id + status='UNPAID' + due_at) için kısmi indeks. Yalnız
-- ödenmemiş faturaları kapsadığı için küçük kalır. Migration psql ile tek
-- ifade olarak çalışır; fatura tablosu küçük, bu yüzden CONCURRENTLY gerekmez.
CREATE INDEX IF NOT EXISTS invoices_unpaid_service_due_idx
    ON invoices (service_id, due_at)
    WHERE status = 'UNPAID';

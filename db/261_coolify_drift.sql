-- 261 — Coolify durum kayması: yapışkan STOPPED onarımı ve yönetici kayma raporu için salt okunur işlevler.
-- Need: bizde STOPPED görünen ama Coolify'da çalışan projeler (syncStatus STOPPED satırlarına bakmadığı için) kalıcı yanlış durumda kalıyordu;
--   yönetici de DB ile Coolify arasındaki farkı tek yerden göremiyordu.
-- Design: yalnız SELECT yapan SECURITY DEFINER işlevler (yazma yok, sır/e-posta dönmez). stopped_heal_candidates yalnız onarılabilir satırları verir:
--   elle durdurulmamış, bağlı olmayan, karantinasız, askıda olmayan hizmet, bilinen kötüye kullanım last_error'ı yok, son 10 dk'da değişmemiş.
-- Geri almak: DROP FUNCTION stopped_heal_candidates(); DROP FUNCTION admin_coolify_drift_rows();
CREATE OR REPLACE FUNCTION stopped_heal_candidates()
RETURNS TABLE (user_id uuid, id uuid, coolify_app_uuid text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT d.user_id, d.id, d.coolify_app_uuid::text
  FROM deployments d JOIN services s ON s.id = d.service_id
  WHERE d.status = 'STOPPED'
    AND d.stopped_by_user_at IS NULL
    AND NOT d.adopted
    AND d.quarantined_at IS NULL
    AND d.coolify_app_uuid IS NOT NULL
    AND COALESCE(d.coolify_resource_kind, 'APPLICATION') = 'APPLICATION'
    AND s.status <> 'SUSPENDED'
    AND COALESCE(d.last_error, '') !~ '^(ABUSE_|OPEN_PROXY_TUNNEL|REMOTE_AGENT_COMMAND_EXECUTION|CRYPTO_MINING_WORKLOAD|NETWORK_ATTACK_TOOL|OBFUSCATED_MALICIOUS_PAYLOAD|PROXY_TUNNEL_WORKLOAD|GAMBLING_CASINO_WORKLOAD|PHISHING_FRAUD_KIT|DEPLOYMENT_POLICY_BLOCKED|RUNTIME_)'
    AND d.resource_move_source_service_id IS NULL
    AND d.updated_at < NOW() - INTERVAL '10 minutes'
  LIMIT 500;
$$;
REVOKE ALL ON FUNCTION stopped_heal_candidates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stopped_heal_candidates() TO hosting_app;

-- Yönetici kayma raporu: bizim bildiğimiz Coolify kaynakları (yalnız uuid/ad/durum alanları).
CREATE OR REPLACE FUNCTION admin_coolify_drift_rows()
RETURNS TABLE (
  kind text, id uuid, name text, coolify_uuid text, status text, service_status text,
  stopped_by_user_at timestamptz, quarantined_at timestamptz, adopted boolean, last_error text
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT 'DEPLOYMENT'::text, d.id, d.name::text, d.coolify_app_uuid::text, d.status::text, s.status::text,
         d.stopped_by_user_at, d.quarantined_at, d.adopted, d.last_error::text
  FROM deployments d JOIN services s ON s.id = d.service_id
  WHERE d.coolify_app_uuid IS NOT NULL
  UNION ALL
  SELECT 'DATABASE'::text, md.id, md.name::text, md.coolify_uuid::text, md.status::text, NULL::text,
         NULL::timestamptz, NULL::timestamptz, FALSE, NULL::text
  FROM managed_databases md WHERE md.coolify_uuid IS NOT NULL
  UNION ALL
  SELECT 'LINKED_RESOURCE'::text, r.id, r.label::text, r.coolify_resource_uuid::text, NULL::text, NULL::text,
         NULL::timestamptz, NULL::timestamptz, FALSE, NULL::text
  FROM deployment_managed_resources r;
$$;
REVOKE ALL ON FUNCTION admin_coolify_drift_rows() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_coolify_drift_rows() TO hosting_app;

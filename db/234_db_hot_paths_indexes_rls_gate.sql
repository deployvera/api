SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS service_collaborators_user_idx ON service_collaborators (user_id);

CREATE OR REPLACE FUNCTION service_access_candidate_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT c.service_id FROM service_collaborators c WHERE c.user_id = app_current_user_id()
    UNION
    SELECT s.id FROM services s WHERE s.user_id = app_current_user_id();
$$;
REVOKE ALL ON FUNCTION service_access_candidate_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION service_access_candidate_ids() TO hosting_app;

ALTER POLICY services_shared_read ON services
    USING (id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(id));
ALTER POLICY deployments_shared_read ON deployments
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));
ALTER POLICY deployments_service_manager_update ON deployments
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));
ALTER POLICY managed_databases_shared_read ON managed_databases
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));
ALTER POLICY database_connections_shared_read ON database_connections
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));
ALTER POLICY invoices_shared_read ON invoices
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));
ALTER POLICY deployment_capacity_shared_read ON deployment_capacity_reservations
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));
ALTER POLICY deployment_capacity_shared_consume ON deployment_capacity_reservations
    USING (service_id IN (SELECT * FROM service_access_candidate_ids()) AND service_collaborator_allowed(service_id));

CREATE INDEX IF NOT EXISTS geo_traffic_log_unresolved_ip_idx ON geo_traffic_log (ip)
    WHERE country_code IS NULL OR city IS NULL;

CREATE INDEX IF NOT EXISTS deployment_events_deployment_idx ON deployment_events (deployment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ticket_messages_sender_idx ON ticket_messages (sender_id);
CREATE INDEX IF NOT EXISTS ticket_attachments_uploader_idx ON ticket_attachments (uploader_id);
CREATE INDEX IF NOT EXISTS product_journey_events_user_idx ON product_journey_events (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS visitor_ip_profiles_user_idx ON visitor_ip_profiles (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS abuse_signal_events_deployment_idx ON abuse_signal_events (deployment_id) WHERE deployment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS abuse_signal_events_user_idx ON abuse_signal_events (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS domain_registrations_deployment_idx ON domain_registrations (deployment_id) WHERE deployment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS domain_registrations_invoice_idx ON domain_registrations (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS database_connections_deployment_idx ON database_connections (deployment_id) WHERE deployment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS deployment_reviews_deployment_idx ON deployment_reviews (deployment_id) WHERE deployment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS soft_containment_events_deployment_idx ON soft_containment_events (deployment_id) WHERE deployment_id IS NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployment_security_notices_owner_id_fkey') THEN
        ALTER TABLE deployment_security_notices
            ADD CONSTRAINT deployment_security_notices_owner_id_fkey
            FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE NOT VALID;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deployment_security_notices_owner_id_fkey' AND NOT convalidated)
       AND NOT EXISTS (SELECT 1 FROM deployment_security_notices n WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = n.owner_id)) THEN
        ALTER TABLE deployment_security_notices VALIDATE CONSTRAINT deployment_security_notices_owner_id_fkey;
    END IF;
END $$;

ANALYZE services, plans, users, deployments, invoices, service_collaborators, geo_traffic_log, product_journey_events;
RESET lock_timeout;

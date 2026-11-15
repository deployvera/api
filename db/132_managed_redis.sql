-- Self-service Redis resources next to PostgreSQL, MongoDB and MySQL. Existing
-- rows are untouched; Redis rows store the ACL default user as their username
-- and a derived label as database_name (Redis has no named databases).
ALTER TABLE managed_databases
  DROP CONSTRAINT IF EXISTS managed_databases_engine_check;

ALTER TABLE managed_databases
  ADD CONSTRAINT managed_databases_engine_check
  CHECK (engine IN ('POSTGRESQL', 'MONGODB', 'MYSQL', 'REDIS'));

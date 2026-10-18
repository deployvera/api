-- Add self-service MySQL resources without changing existing database rows.
ALTER TABLE managed_databases
  DROP CONSTRAINT IF EXISTS managed_databases_engine_check;

ALTER TABLE managed_databases
  ADD CONSTRAINT managed_databases_engine_check
  CHECK (engine IN ('POSTGRESQL', 'MONGODB', 'MYSQL'));

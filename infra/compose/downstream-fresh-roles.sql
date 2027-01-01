\getenv app_login POSTGRES_APP_USER
SELECT :'app_login' = 'rakazo_runtime' AS initialize \gset
\if :initialize
DO $fresh$
BEGIN
  IF current_database() IN ('postgres', 'template0', 'template1') OR
     EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('rakazo_app', 'rakazo_runtime')) THEN
    RAISE EXCEPTION 'Fresh Rakazo roles require a new application database and unused role names';
  END IF;
  CREATE ROLE rakazo_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  EXECUTE format('ALTER DATABASE %I SET rakazo.bot_memory_fresh_runtime_role TO %L',
                 current_database(), 'rakazo_runtime');
END
$fresh$;
\endif

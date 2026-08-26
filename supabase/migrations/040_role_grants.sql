-- Grants for the PostgREST roles.
--
-- Supabase's newer Postgres images stopped handing `anon`,
-- `authenticated` and `service_role` blanket DML on tables created by
-- `postgres`: the default ACL now carries only TRUNCATE/REFERENCES/
-- TRIGGER/MAINTAIN, so every table these migrations create is
-- unreadable through the API and the app reports "permission denied
-- for table profiles" on first load.
--
-- Authorisation still lives in RLS (enabled on every table with
-- account-scoped policies). These grants only restore the table-level
-- access RLS is evaluated on top of, and they are idempotent, so a
-- project that already has them is unaffected.
--
-- `anon` is deliberately left out: nothing in the app touches a table
-- before sign-in. Auth itself runs through GoTrue, which does not need
-- table privileges here.

-- Extension-owned functions (pgvector) are not ours to grant; the
-- blanket EXECUTE below skips them with a WARNING per function, which
-- is noise rather than failure.
SET client_min_messages TO error;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public
  TO authenticated, service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public
  TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public
  TO authenticated, service_role;

-- And for whatever later migrations add.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;

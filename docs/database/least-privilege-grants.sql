-- Phase 4A.2C3A least-privilege design for the application database role. NOT APPLIED BY MIGRATIONS.
-- See "Database least-privilege design" in docs/architecture/tradingview-paper-execution-authority.md
-- for the cutover and rollback procedure. Run as the migration identity that owns the schema, after
-- creating both roles:
--
--   CREATE ROLE ai_trader_migrator LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '...';
--   CREATE ROLE ai_trader_app      LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '...';
--
-- The application needs DML, sequences and PUBLIC function execution. Trigger functions run as the
-- invoker, so it needs read access to every table they consult. It must never own a table: an owner
-- can disable or drop the triggers this system relies on.

GRANT USAGE ON SCHEMA public TO ai_trader_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ai_trader_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ai_trader_app;
REVOKE ALL ON TABLE public."_prisma_migrations" FROM ai_trader_app;

-- Objects created by later migrations follow the same rule without a manual step.
ALTER DEFAULT PRIVILEGES FOR ROLE ai_trader_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ai_trader_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ai_trader_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ai_trader_app;

-- B2 protected relations can be absent when this script is run before their migrations.
DO $b2_revoke$
DECLARE
    grant_entry record;
BEGIN
    FOR grant_entry IN
        SELECT DISTINCT c.relname, c.relkind,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(c.relacl,
            pg_catalog.acldefault(
                CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END,
                c.relowner
            )
        )) acl
        WHERE n.nspname = 'public' AND acl.grantee <> c.relowner
          AND (
              c.relkind = 'r' AND c.relname IN (
                  'PaperAssuranceAssumptionSet', 'PaperAssurancePolicyVersion',
                  'PaperAssuranceFixtureIdentity', 'PaperAssuranceEligibilityEpoch',
                  'PaperAssuranceActiveEpoch', 'PaperAssuranceEpochEvent',
                  'PaperAssuranceScopeEvent', 'PaperAssuranceAttempt',
                        'PaperAssuranceEpisodeHead', 'PaperAssuranceEpisodeEvent',
                        'PaperAssuranceFixtureClosureEvidence', 'PaperAssuranceFixtureClosureTerminal'
              )
              OR c.relkind = 'S' AND EXISTS (
                  SELECT 1 FROM pg_catalog.pg_depend d
                  JOIN pg_catalog.pg_class parent ON parent.oid = d.refobjid
                  WHERE d.classid = 'pg_catalog.pg_class'::regclass
                    AND d.refclassid = 'pg_catalog.pg_class'::regclass
                    AND d.objid = c.oid AND d.deptype IN ('a', 'i')
                    AND parent.relnamespace = n.oid AND parent.relname IN (
                        'PaperAssuranceAssumptionSet', 'PaperAssurancePolicyVersion',
                        'PaperAssuranceFixtureIdentity', 'PaperAssuranceEligibilityEpoch',
                        'PaperAssuranceActiveEpoch', 'PaperAssuranceEpochEvent',
                        'PaperAssuranceScopeEvent', 'PaperAssuranceAttempt',
                        'PaperAssuranceEpisodeHead', 'PaperAssuranceEpisodeEvent',
                        'PaperAssuranceFixtureClosureEvidence', 'PaperAssuranceFixtureClosureTerminal'
                    )
              )
          )
    LOOP
        EXECUTE format('REVOKE ALL ON %s public.%I FROM %s CASCADE',
            CASE WHEN grant_entry.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
            grant_entry.relname, grant_entry.grantee);
    END LOOP;
    FOR grant_entry IN
        SELECT DISTINCT p.oid::regprocedure AS signature,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
        WHERE n.nspname = 'public' AND starts_with(p.proname, 'b2_') AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s CASCADE', grant_entry.signature, grant_entry.grantee);
    END LOOP;
END;
$b2_revoke$;

-- M2.1A.1 ownership foundation: runtime may inspect evidence only.
-- Conditional for rehearsal against migration 117 and earlier.
DO $ownership_revoke$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY['TrackedPositionOwnership', 'TrackedPositionOwnershipTransition']
    LOOP
        IF to_regclass(format('public.%I', relation_name)) IS NOT NULL THEN
            EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE public.%I FROM ai_trader_app, PUBLIC CASCADE', relation_name);
        END IF;
    END LOOP;
END
$ownership_revoke$;

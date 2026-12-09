BEGIN;

-- Publication denial and policy definitions

CREATE FUNCTION public.b2_publication_authorized()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $denial$SELECT false$denial$;

-- Remove explicit defaults and the built-in PUBLIC grant in the creating transaction.
DO $revoke$
DECLARE
    grantee_name text;
BEGIN
    FOR grantee_name IN
        SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) END
        FROM pg_catalog.pg_proc AS p
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
        ) AS acl
        WHERE p.oid = 'public.b2_publication_authorized()'::pg_catalog.regprocedure
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE 'REVOKE ALL ON FUNCTION public.b2_publication_authorized() FROM '
            || grantee_name || ' CASCADE';
    END LOOP;
END;
$revoke$;

DO $audit$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'public.b2_publication_authorized()'::pg_catalog.regprocedure
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (p.proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$audit$;

CREATE TABLE public."PaperAssuranceAssumptionSet" (
    "version" integer PRIMARY KEY,
    "definition" jsonb NOT NULL,
    "digest" bytea NOT NULL,
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    CONSTRAINT "PaperAssuranceAssumptionSet_identity_key" UNIQUE ("version", "digest")
);

CREATE TABLE public."PaperAssurancePolicyVersion" (
    "version" integer PRIMARY KEY,
    "assumptionVersion" integer NOT NULL,
    "assumptionDigest" bytea NOT NULL,
    "maxObservationAgeMs" integer NOT NULL CHECK ("maxObservationAgeMs" > 0),
    "maxProofLifetimeMs" integer NOT NULL CHECK ("maxProofLifetimeMs" > 0),
    "definition" jsonb NOT NULL,
    "digest" bytea NOT NULL,
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    CONSTRAINT "PaperAssurancePolicyVersion_identity_key" UNIQUE ("version", "digest"),
    CONSTRAINT "PaperAssurancePolicyVersion_assumption_fkey"
        FOREIGN KEY ("assumptionVersion", "assumptionDigest")
        REFERENCES public."PaperAssuranceAssumptionSet" ("version", "digest")
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION public.b2_guard_policy_definition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $guard$
DECLARE
    latest integer;
    projection jsonb;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'B2 policy and assumption history is immutable' USING ERRCODE = '55000';
    END IF;
    IF NOT pg_try_advisory_xact_lock(4212, 1) THEN
        RAISE EXCEPTION 'B2 policy definition lock unavailable' USING ERRCODE = '55P03';
    END IF;
    IF jsonb_typeof(NEW."definition") IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'B2 definitions must be JSON objects' USING ERRCODE = '23514';
    END IF;

    IF TG_RELID = 'public."PaperAssuranceAssumptionSet"'::regclass THEN
        SELECT max("version") INTO latest FROM public."PaperAssuranceAssumptionSet";
        projection := jsonb_build_array('B2_ASSUMPTION_SET_V1', NEW."version", NEW."definition");
    ELSIF TG_RELID = 'public."PaperAssurancePolicyVersion"'::regclass THEN
        SELECT max("version") INTO latest FROM public."PaperAssurancePolicyVersion";
        PERFORM 1 FROM public."PaperAssuranceAssumptionSet"
        WHERE "version" = NEW."assumptionVersion" AND "digest" = NEW."assumptionDigest"
        FOR KEY SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 policy must reference an exact assumption version and digest'
                USING ERRCODE = '23503';
        END IF;
        projection := jsonb_build_array(
            'B2_POLICY_VERSION_V1', NEW."version", NEW."assumptionVersion",
            encode(NEW."assumptionDigest", 'hex'), NEW."maxObservationAgeMs",
            NEW."maxProofLifetimeMs", NEW."definition"
        );
    ELSE
        RAISE EXCEPTION 'Unsupported B2 policy trigger binding';
    END IF;

    IF NEW."version" IS DISTINCT FROM coalesce(latest::bigint, 0) + 1 THEN
        RAISE EXCEPTION 'B2 definition version must be contiguous' USING ERRCODE = '23514';
    END IF;
    NEW."digest" := sha256(convert_to(projection::text, 'UTF8'));
    NEW."recordedAt" := clock_timestamp();
    RETURN NEW;
END;
$guard$;

CREATE TRIGGER "PaperAssuranceAssumptionSet_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceAssumptionSet"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_policy_definition();

CREATE TRIGGER "PaperAssuranceAssumptionSet_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceAssumptionSet"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_policy_definition();

CREATE TRIGGER "PaperAssurancePolicyVersion_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssurancePolicyVersion"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_policy_definition();

CREATE TRIGGER "PaperAssurancePolicyVersion_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssurancePolicyVersion"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_policy_definition();

DO $revoke$
DECLARE
    grant_entry record;
BEGIN
    FOR grant_entry IN
        SELECT c.relname,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        WHERE c.oid IN ('public."PaperAssuranceAssumptionSet"'::regclass,
                        'public."PaperAssurancePolicyVersion"'::regclass)
          AND acl.grantee <> c.relowner
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE',
                       grant_entry.relname, grant_entry.grantee);
    END LOOP;

    FOR grant_entry IN
        SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                    ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.b2_guard_policy_definition()'::regprocedure
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.b2_guard_policy_definition() FROM %s CASCADE',
                       grant_entry.grantee);
    END LOOP;
END;
$revoke$;

DO $audit$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_proc
        WHERE oid = 'public.b2_guard_policy_definition()'::regprocedure
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$audit$;

-- Credential, B1 and virgin-account evidence

-- Each field is framed as a signed network-order length followed by its bytes.
-- The reserved length -1 separates NULL from an empty byte string.
CREATE FUNCTION public.b2_frame(value bytea)
RETURNS bytea
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $frame$
    SELECT CASE WHEN value IS NULL THEN int4send(-1)
                ELSE int4send(octet_length(value)) || value END
$frame$;

CREATE FUNCTION public.b2_credential_ciphertext_digest(
    api_key text, api_secret text, access_token text, refresh_token text
)
RETURNS bytea
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $ciphertext$
    SELECT sha256(
        public.b2_frame(convert_to('B2_CREDENTIAL_CIPHERTEXT_V1', 'UTF8')) ||
        public.b2_frame(convert_to(api_key, 'UTF8')) ||
        public.b2_frame(convert_to(api_secret, 'UTF8')) ||
        public.b2_frame(convert_to(access_token, 'UTF8')) ||
        public.b2_frame(convert_to(refresh_token, 'UTF8'))
    )
$ciphertext$;

CREATE FUNCTION public.b2_credential_projection(account_id integer, configuration_revision text)
RETURNS bytea
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $projection$
    SELECT public.b2_frame(convert_to('B2_CREDENTIAL_PROJECTION_V1', 'UTF8')) ||
        public.b2_frame(int4send(credential.id)) ||
        public.b2_frame(int4send(credential."tradingAccountId")) ||
        public.b2_frame(convert_to(credential."authType"::text, 'UTF8')) ||
        public.b2_frame(convert_to(credential.status::text, 'UTF8')) ||
        public.b2_frame(convert_to(credential."keyFingerprint", 'UTF8')) ||
        public.b2_frame(int8send((extract(epoch FROM
            credential."revokedAt" - timestamp '1970-01-01 00:00:00') * 1000000)::bigint)) ||
        public.b2_frame(int8send((extract(epoch FROM
            credential."verifiedAt" - timestamp '1970-01-01 00:00:00') * 1000000)::bigint)) ||
        public.b2_frame(int4send(credential."encryptionVersion")) ||
        public.b2_frame(convert_to(configuration_revision, 'UTF8')) ||
        public.b2_frame(public.b2_credential_ciphertext_digest(
            credential."apiKeyCiphertext", credential."apiSecretCiphertext",
            credential."accessTokenCiphertext", credential."refreshTokenCiphertext"
        ))
    FROM public."TradingAccountCredential" credential
    WHERE credential."tradingAccountId" = account_id
      AND configuration_revision IS NOT NULL
$projection$;

DO $revoke$
DECLARE
    grant_entry record;
BEGIN
    FOR grant_entry IN
        SELECT DISTINCT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE n.nspname = 'public'
          AND p.oid IN (
              'public.b2_frame(bytea)'::regprocedure,
              'public.b2_credential_ciphertext_digest(text,text,text,text)'::regprocedure,
              'public.b2_credential_projection(integer,text)'::regprocedure
          )
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM %s CASCADE',
            grant_entry.proname, grant_entry.arguments, grant_entry.grantee);
    END LOOP;
END;
$revoke$;

DO $audit$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_proc
        WHERE oid IN (
            'public.b2_frame(bytea)'::regprocedure,
            'public.b2_credential_ciphertext_digest(text,text,text,text)'::regprocedure,
            'public.b2_credential_projection(integer,text)'::regprocedure
        )
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$audit$;

-- Evidence exclusions operate across the bound account, regardless of the
-- candidate episode and before narrowing acquisitions by broker account number.
CREATE FUNCTION public.b2_b1_account_contradiction(
    account_id integer, broker_account_number text, broker_namespace text, raw_generation bigint
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $contradiction$
    WITH scoped_attempts AS (
        SELECT a.id, a."brokerAccountId"
        FROM public."BrokerEvidenceAttempt" a
        WHERE a."accountId" = account_id AND a.namespace = broker_namespace
          AND a.environment = 'PAPER'
    ), latest_observations AS (
        SELECT DISTINCT ON (o."positionId") o.state
        FROM public."PositionQuantityDiagnostic" d
        JOIN public."PositionQuantityObservation" o ON o."positionId" = d."positionId"
        WHERE d."accountId" = account_id AND d.namespace = broker_namespace
          AND d.environment = 'PAPER'
        ORDER BY o."positionId", o.version DESC
    )
    SELECT EXISTS (
        SELECT FROM public."BrokerEvidenceGeneration" g
        WHERE g."accountId" = account_id AND g.version <= raw_generation
          AND g.reason IN ('ACTIVITY_DISAPPEARED', 'INCONSISTENT')
    ) OR EXISTS (
        SELECT FROM scoped_attempts a
        WHERE a."brokerAccountId" IS DISTINCT FROM broker_account_number
    ) OR EXISTS (
        SELECT FROM scoped_attempts a
        JOIN public."BrokerEvidencePage" p ON p."attemptId" = a.id
        WHERE p.rejected
    ) OR EXISTS (
        SELECT FROM scoped_attempts a
        JOIN public."BrokerEvidenceTerminal" t ON t."attemptId" = a.id
        WHERE t.outcome = 'INCONSISTENT'
    ) OR EXISTS (
        SELECT FROM public."BrokerEvidenceFact" f
        WHERE f."accountId" = account_id AND f."brokerAccountId" = broker_account_number
          AND f.namespace = broker_namespace AND f.environment = 'PAPER'
        GROUP BY f."activityId"
        HAVING count(DISTINCT public.b1_normalized_fact(f.facts)) > 1
            OR bool_or(public.b1_normalized_fact(f.facts) IS NULL)
    ) OR EXISTS (
        SELECT FROM latest_observations WHERE state = 'HELD'
    )
$contradiction$;

-- This predicate consumes the v4 trigger's immutable opening-fill and
-- predecessor evidence and independently rechecks its live dependencies.
CREATE FUNCTION public.b2_b1_episode_eligible(
    account_id integer, position_id integer, security_id integer, opened_at timestamp,
    broker_account_number text, broker_namespace text, observation_version bigint,
    attempt_id uuid, raw_generation bigint, cutoff timestamptz, max_observation_age_ms integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $eligible$
    SELECT EXISTS (
        SELECT
        FROM public."PositionQuantityDiagnostic" d
        JOIN public."TrackedPosition" p ON p.id = d."positionId"
        JOIN public."TradingAccount" account ON account.id = d."accountId"
        JOIN LATERAL (
            SELECT *
            FROM public."PositionQuantityObservation" candidate
            WHERE candidate."positionId" = d."positionId"
            ORDER BY candidate.version DESC LIMIT 1
        ) o ON true
        JOIN public."BrokerEvidenceAttempt" a ON a.id = o."attemptId"
        JOIN public."BrokerEvidenceTerminal" t ON t."attemptId" = a.id
        WHERE max_observation_age_ms > 0
          AND d."accountId" = account_id AND d."positionId" = position_id
          AND d."securityId" = security_id AND d."openedAt" = opened_at
          AND d.namespace = broker_namespace AND d.environment = 'PAPER' AND d.broker = 'alpaca'
          AND account.environment = 'PAPER' AND account.broker = 'ALPACA'
          AND account."brokerAccountId" = broker_account_number
          AND a."accountId" = d."accountId" AND a.namespace = d.namespace
          AND a.environment = d.environment AND a."brokerAccountId" = broker_account_number
          AND o.version = observation_version AND o."attemptId" = attempt_id
          AND o."contractVersion" = 4 AND o.state = 'UNVERIFIED'
          AND o.generation = raw_generation
          AND raw_generation = coalesce((
              SELECT max(g.version) FROM public."BrokerEvidenceGeneration" g
              WHERE g."accountId" = account_id
          ), 0)
          AND o.attributable IS NOT NULL AND o.attributable = o.aggregate
          AND o."observedAt" <= cutoff AT TIME ZONE 'UTC'
          AND cutoff AT TIME ZONE 'UTC' < o."observedAt" + max_observation_age_ms * interval '1 millisecond'
          AND o.sample = jsonb_build_object('status', p.status, 'qty', p.qty,
              'lastSyncedAt', p."lastSyncedAt", 'closedAt', p."closedAt",
              'rawPositionJson', p."rawPositionJson")
          AND o.evidence->'attribution' = public.b1_attribution(account_id, p.id, security_id, p.symbol)
          AND o.evidence @> '{"applicable":true,"traversalComplete":true,"predecessorCompared":true,
                            "openingFillCoverage":true,"corroboratedFills":true,"conflict":false,
                            "superseded":false,"incomplete":false}'::jsonb
          AND t.outcome = 'TRAVERSAL_EXHAUSTED' AND a."predecessorId" IS NOT NULL
          AND NOT (a.query ?| ARRAY['orderId', 'activityTypes'])
          AND t."endedAt" >= greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt"))
          AND public.b1_instant(a.query->>'until') >=
              greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")) AT TIME ZONE 'UTC'
          AND NOT public.b1_newer_covering_attempt(a.id, p."openedAt",
              greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")))
          AND NOT public.b2_b1_account_contradiction(account_id, broker_account_number,
              broker_namespace, raw_generation)
    )
$eligible$;

DO $revoke$
DECLARE
    grant_entry record;
BEGIN
    FOR grant_entry IN
        SELECT DISTINCT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('b2_b1_account_contradiction', 'b2_b1_episode_eligible')
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM %s CASCADE',
            grant_entry.proname, grant_entry.arguments, grant_entry.grantee);
    END LOOP;

    IF EXISTS (
        SELECT 1 FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('b2_b1_account_contradiction', 'b2_b1_episode_eligible')
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$revoke$;

-- Follow stored relational links in both directions. External broker order IDs
-- are scoped by account and broker and never attributed by symbol.
CREATE FUNCTION public.b2_virgin_account(account_id integer)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $virgin$
    WITH RECURSIVE nodes(node, account, terminal, direct_account) AS (
        SELECT 'i:' || x.id, x."tradingAccountId",
               lower(btrim(x.status)) IN ('filled','canceled','cancelled','expired','rejected','replaced','done_for_day','calculated','blocked'), true
        FROM public."OrderIntent" x
        UNION ALL
        SELECT 'p:' || x.id, x."tradingAccountId",
               x.status = 'closed' AND x."closedAt" IS NOT NULL, true
        FROM public."TrackedPosition" x
        UNION ALL
        SELECT 'o:' || x.id, x."tradingAccountId",
               lower(btrim(x.status)) IN ('filled','canceled','cancelled','expired','rejected','replaced','done_for_day','calculated'), true
        FROM public."BrokerOrder" x
        UNION ALL
        SELECT 'a:' || x.id, x."tradingAccountId",
               false, true
        FROM public."BrokerActivity" x
        UNION ALL
        SELECT 'c:' || x.id, x."tradingAccountId",
               x.status = 'RELEASED' AND x."releasedAt" IS NOT NULL, true
        FROM public."EntryExposureClaim" x
        UNION ALL
        SELECT 's:' || x.id, x."tradingAccountId",
               false, true
        FROM public."ExternalSignalBrokerSendPermission" x
        UNION ALL
        SELECT 'r:' || x.id, NULL::integer,
               false, false
        FROM public."ExternalSignalBrokerSendResolution" x
        UNION ALL
        SELECT 't:' || x.id, NULL::integer,
               false, false
        FROM public."ExternalSignalBrokerDispatchConsumption" x
        UNION ALL
        SELECT 'm:' || x.id, d."tradingAccountId",
               false, false
        FROM public."MarketPolicyBrokerDispatchConsumption" x JOIN public."MarketPolicyBrokerDispatchDecision" d ON d.id = x."decisionId"
        UNION ALL
        SELECT 'b:' || x.id, x."tradingAccountId",
               false, true
        FROM public."OrderIntentBrokerPostOpportunity" x
        UNION ALL
        SELECT 'assignment:' || x.id, x."tradingAccountId", true, false
        FROM public."TradingAccountSubscription" x
    ), stored_links(origin, destination) AS (
        SELECT 'i:' || x.id, 'p:' || x."trackedPositionId" FROM public."OrderIntent" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 'o:' || x.id, 'i:' || x."orderIntentId" FROM public."BrokerOrder" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'o:' || x.id, 'p:' || x."trackedPositionId" FROM public."BrokerOrder" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 'a:' || x.id, 'i:' || x."orderIntentId" FROM public."BrokerActivity" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'a:' || x.id, 'o:' || x."brokerOrderRecordId" FROM public."BrokerActivity" x
        WHERE x."brokerOrderRecordId" IS NOT NULL
        UNION ALL
        SELECT 'a:' || x.id, 'p:' || x."trackedPositionId" FROM public."BrokerActivity" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 'c:' || x.id, 'i:' || x."orderIntentId" FROM public."EntryExposureClaim" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'c:' || x.id, 'p:' || x."trackedPositionId" FROM public."EntryExposureClaim" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 'i:' || x."orderIntentId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 't:' || x."tradingViewDispatchConsumptionId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."tradingViewDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 'm:' || x."marketPolicyDispatchConsumptionId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."marketPolicyDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 'c:' || x."entryExposureClaimId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."entryExposureClaimId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 'i:' || x."orderIntentId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 's:' || x."permissionId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."permissionId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 't:' || x."tradingViewDispatchConsumptionId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."tradingViewDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 'm:' || x."marketPolicyDispatchConsumptionId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."marketPolicyDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 't:' || x.id, 'i:' || x."orderIntentId" FROM public."ExternalSignalBrokerDispatchConsumption" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 't:' || x.id, 'm:' || x."marketPolicyDispatchConsumptionId" FROM public."ExternalSignalBrokerDispatchConsumption" x
        WHERE x."marketPolicyDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 't:' || x.id, 'b:' || x."brokerPostOpportunityId" FROM public."ExternalSignalBrokerDispatchConsumption" x
        WHERE x."brokerPostOpportunityId" IS NOT NULL
        UNION ALL
        SELECT 'm:' || x.id, 'i:' || x."orderIntentId" FROM public."MarketPolicyBrokerDispatchConsumption" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'm:' || x.id, 'b:' || x."brokerPostOpportunityId" FROM public."MarketPolicyBrokerDispatchConsumption" x
        WHERE x."brokerPostOpportunityId" IS NOT NULL
        UNION ALL
        SELECT 'b:' || x.id, 'i:' || x."orderIntentId" FROM public."OrderIntentBrokerPostOpportunity" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'i:' || x.id, 'assignment:' || x."tradingAccountSubscriptionId"
        FROM public."OrderIntent" x WHERE x."tradingAccountSubscriptionId" IS NOT NULL
        UNION ALL
        SELECT 'p:' || x.id, 'assignment:' || x."tradingAccountSubscriptionId"
        FROM public."TrackedPosition" x WHERE x."tradingAccountSubscriptionId" IS NOT NULL
        UNION ALL
        SELECT 'b:' || x.id, 'assignment:' || x."accountSubscriptionId"
        FROM public."OrderIntentBrokerPostOpportunity" x
        UNION ALL
        SELECT 'a:' || a.id, 'o:' || o.id
        FROM public."BrokerActivity" a
        JOIN public."BrokerOrder" o ON o."brokerOrderId" = a."orderId" AND o.broker = a.broker
          AND o."tradingAccountId" = a."tradingAccountId"
        WHERE a."brokerOrderRecordId" IS NULL
    ), edges(origin, destination) AS (
        SELECT origin, destination FROM stored_links
        UNION ALL
        SELECT destination, origin FROM stored_links
    ), reachable(origin, node) AS (
        SELECT node, node FROM nodes
        UNION
        SELECT r.origin, e.destination FROM reachable r JOIN edges e ON e.origin = r.node
    ), associations AS (
        SELECT r.origin, count(DISTINCT n.account) AS accounts, min(n.account) AS account
        FROM reachable r JOIN nodes n ON n.node = r.node
        GROUP BY r.origin
    )
    SELECT account_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM nodes n JOIN associations a ON a.origin = n.node
        WHERE n.node NOT LIKE 'assignment:%'
          AND (a.accounts <> 1 OR a.account = account_id
           OR (n.direct_account AND n.account IS NULL AND n.terminal IS DISTINCT FROM true)
          )
    )
$virgin$;

DO $revoke$
DECLARE
    grantee_name text;
BEGIN
    FOR grantee_name IN
        SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.b2_virgin_account(integer)'::regprocedure
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.b2_virgin_account(integer) FROM %s CASCADE', grantee_name);
    END LOOP;

    IF EXISTS (
        SELECT FROM pg_proc WHERE oid = 'public.b2_virgin_account(integer)'::regprocedure
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$revoke$;

-- Eligibility epochs and active slots

CREATE TABLE public."PaperAssuranceFixtureIdentity" (
    "accountId" integer PRIMARY KEY,
    "brokerAccountNumber" text NOT NULL UNIQUE,
    "brokerAccountUuid" uuid NOT NULL UNIQUE,
    "credentialId" integer NOT NULL,
    "credentialFingerprint" text NOT NULL,
    "evidenceReference" text NOT NULL,
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    CONSTRAINT "PaperAssuranceFixtureIdentity_broker_binding_key"
        UNIQUE ("accountId", "brokerAccountNumber", "brokerAccountUuid")
);

CREATE TABLE public."PaperAssuranceEligibilityEpoch" (
    id uuid PRIMARY KEY,
    "accountId" integer NOT NULL,
    namespace text NOT NULL,
    "brokerAccountNumber" text NOT NULL,
    "brokerAccountUuid" uuid NOT NULL,
    environment public."TradingAccountEnvironment" NOT NULL,
    endpoint text NOT NULL,
    "credentialId" integer NOT NULL,
    "credentialFingerprint" text NOT NULL,
    "configurationRevision" text NOT NULL,
    "assumptionVersion" integer NOT NULL,
    "assumptionDigest" bytea NOT NULL,
    "assignmentId" integer NOT NULL,
    "strategyId" integer NOT NULL,
    "subscriptionId" integer NOT NULL,
    "securityId" integer NOT NULL,
    "providerAssetId" text NOT NULL,
    version integer NOT NULL,
    "publicationEligible" boolean NOT NULL,
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    CONSTRAINT "PaperAssuranceEligibilityEpoch_frozen_binding_key"
        UNIQUE (id, "accountId", "securityId", "brokerAccountNumber", "brokerAccountUuid", namespace, environment),
    CONSTRAINT "PaperAssuranceEligibilityEpoch_identity_fkey"
        FOREIGN KEY ("accountId", "brokerAccountNumber", "brokerAccountUuid")
        REFERENCES public."PaperAssuranceFixtureIdentity" ("accountId", "brokerAccountNumber", "brokerAccountUuid")
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT "PaperAssuranceEligibilityEpoch_assumption_fkey"
        FOREIGN KEY ("assumptionVersion", "assumptionDigest")
        REFERENCES public."PaperAssuranceAssumptionSet" ("version", "digest")
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION public.b2_guard_fixture_epoch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $epoch$
DECLARE
    binding public."PaperAssuranceFixtureIdentity"%ROWTYPE;
    identity_key bigint;
    bound_security_id integer;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'B2 fixture identity and epoch are immutable' USING ERRCODE = '55000';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'B2 fixture eligibility requires READ COMMITTED' USING ERRCODE = '25000';
    END IF;

    LOCK TABLE
        public."BrokerActivity", public."BrokerOrder", public."EntryExposureClaim",
        public."EntryExposureClaimEvent", public."ExternalSignalBrokerDispatchConsumption",
        public."ExternalSignalBrokerSendPermission", public."ExternalSignalBrokerSendResolution",
        public."MarketPolicyBrokerDispatchConsumption", public."MarketPolicyBrokerDispatchDecision",
        public."OrderIntent", public."OrderIntentBrokerPostOpportunity", public."PositionExitState",
        public."Security", public."Subscription", public."TrackedPosition",
        public."TradingAccount", public."TradingAccountCredential", public."TradingAccountSubscription"
        IN SHARE ROW EXCLUSIVE MODE NOWAIT;

    IF NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 fixture identity lock unavailable' USING ERRCODE = '55P03';
    END IF;

    IF TG_RELID = 'public."PaperAssuranceFixtureIdentity"'::regclass THEN
        IF NEW."brokerAccountNumber" IS NULL OR NEW."brokerAccountNumber" !~ '^[A-Za-z0-9]+$'
           OR NEW."brokerAccountUuid" IS NULL OR NEW."brokerAccountUuid" = '00000000-0000-0000-0000-000000000000'
           OR NEW."evidenceReference" IS NULL OR NEW."evidenceReference" !~ '[^[:space:]]' THEN
            RAISE EXCEPTION 'Invalid fixture broker mapping' USING ERRCODE = '23514';
        END IF;
        binding."brokerAccountNumber" := NEW."brokerAccountNumber";
        binding."brokerAccountUuid" := NEW."brokerAccountUuid";
        binding."credentialId" := NEW."credentialId";
        binding."credentialFingerprint" := NEW."credentialFingerprint";
    ELSE
        SELECT * INTO binding FROM public."PaperAssuranceFixtureIdentity"
        WHERE "accountId" = NEW."accountId" FOR KEY SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 epoch requires an independent fixture mapping' USING ERRCODE = '23503';
        END IF;
    END IF;

    FOR identity_key IN
        SELECT DISTINCT key FROM unnest(ARRAY[
            hashtextextended('b2:alpaca:paper:number:' || binding."brokerAccountNumber", 0),
            hashtextextended('b2:alpaca:paper:uuid:' || binding."brokerAccountUuid"::text, 0)
        ]) keys(key) ORDER BY key
    LOOP
        IF NOT pg_try_advisory_xact_lock(identity_key) THEN
            RAISE EXCEPTION 'B2 canonical broker identity lock unavailable' USING ERRCODE = '55P03';
        END IF;
    END LOOP;

    PERFORM FROM public."TradingAccount" a
    WHERE a.id = NEW."accountId" AND a.broker = 'ALPACA' AND a.environment = 'PAPER'
      AND a."brokerAccountId" = binding."brokerAccountNumber"
    FOR NO KEY UPDATE NOWAIT;
    IF NOT FOUND OR EXISTS (
        SELECT FROM public."TradingAccount" a
        WHERE a.broker = 'ALPACA' AND a.environment = 'PAPER' AND a.id <> NEW."accountId"
          AND a."brokerAccountId" = binding."brokerAccountNumber"
    ) THEN
        RAISE EXCEPTION 'Missing or duplicate PAPER broker identity' USING ERRCODE = '23514';
    END IF;

    PERFORM FROM public."TradingAccountCredential" c
    WHERE c.id = binding."credentialId" AND c."tradingAccountId" = NEW."accountId"
      AND c."keyFingerprint" = binding."credentialFingerprint"
      AND c.status = 'ACTIVE' AND c."verifiedAt" IS NOT NULL AND c."revokedAt" IS NULL
    FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 credential binding mismatch' USING ERRCODE = '23514';
    END IF;

    IF TG_RELID = 'public."PaperAssuranceEligibilityEpoch"'::regclass THEN
        IF NEW.environment IS DISTINCT FROM 'PAPER' OR NEW.namespace IS DISTINCT FROM 'ALPACA_TRADING'
           OR NEW.endpoint IS DISTINCT FROM 'https://paper-api.alpaca.markets'
           OR NEW."configurationRevision" IS NULL OR NEW."configurationRevision" !~ '[^[:space:]]'
           OR NEW."providerAssetId" IS NULL OR NEW."providerAssetId" !~ '[^[:space:]]' THEN
            RAISE EXCEPTION 'Invalid PAPER fixture epoch scope' USING ERRCODE = '23514';
        END IF;
        IF NEW."credentialId" IS DISTINCT FROM binding."credentialId"
           OR NEW."credentialFingerprint" IS DISTINCT FROM binding."credentialFingerprint" THEN
            RAISE EXCEPTION 'B2 credential binding mismatch' USING ERRCODE = '23514';
        END IF;
        SELECT security.id INTO bound_security_id FROM public."TradingAccountSubscription" a
        JOIN public."Subscription" subscription ON subscription.id = a."subscriptionId"
        JOIN public."Security" security ON security.id = subscription."securityId"
        WHERE a.id = NEW."assignmentId" AND a."tradingAccountId" = NEW."accountId"
          AND subscription.id = NEW."subscriptionId"
          AND a."routingStrategyId" = NEW."strategyId" AND subscription."strategyId" = NEW."strategyId"
          AND a."routingSecurityId" = security.id
        FOR KEY SHARE OF a, subscription, security NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 assignment binding mismatch' USING ERRCODE = '23514';
        END IF;
        NEW."securityId" := bound_security_id;
        NEW."brokerAccountNumber" := binding."brokerAccountNumber";
        NEW."brokerAccountUuid" := binding."brokerAccountUuid";
        IF NOT pg_try_advisory_xact_lock(hashtextextended(
            'entry-exposure:' || NEW."accountId" || ':' || NEW."securityId", 0)) THEN
            RAISE EXCEPTION 'B2 fixture exposure lock unavailable' USING ERRCODE = '55P03';
        END IF;
        PERFORM FROM public."PaperAssuranceAssumptionSet"
        WHERE "version" = NEW."assumptionVersion" AND digest = NEW."assumptionDigest"
        FOR KEY SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 assumption binding mismatch' USING ERRCODE = '23503';
        END IF;
        IF EXISTS (
            SELECT FROM public."TradingAccount" a
            LEFT JOIN public."PaperAssuranceFixtureIdentity" i ON i."accountId" = a.id
            WHERE a.broker = 'ALPACA' AND a.environment = 'PAPER' AND a."brokerAccountId" IS NOT NULL
              AND i."brokerAccountNumber" IS DISTINCT FROM a."brokerAccountId"
        ) OR NOT public.b2_virgin_account(NEW."accountId") THEN
            RAISE EXCEPTION 'B2 fixture account inventory is ambiguous or non-virgin' USING ERRCODE = '23514';
        END IF;
        NEW.version := 1;
        NEW."publicationEligible" := public.b2_publication_authorized();
    END IF;
    NEW."recordedAt" := clock_timestamp();
    RETURN NEW;
END;
$epoch$;

CREATE TRIGGER "PaperAssuranceFixtureIdentity_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceFixtureIdentity"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_fixture_epoch();
CREATE TRIGGER "PaperAssuranceFixtureIdentity_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceFixtureIdentity"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_fixture_epoch();
CREATE TRIGGER "PaperAssuranceEligibilityEpoch_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceEligibilityEpoch"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_fixture_epoch();
CREATE TRIGGER "PaperAssuranceEligibilityEpoch_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceEligibilityEpoch"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_fixture_epoch();

DO $protect$
DECLARE
    grant_entry record;
BEGIN
    FOR grant_entry IN
        SELECT DISTINCT c.relname,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        WHERE c.oid IN ('public."PaperAssuranceFixtureIdentity"'::regclass,
                        'public."PaperAssuranceEligibilityEpoch"'::regclass)
          AND acl.grantee <> c.relowner
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE',
                       grant_entry.relname, grant_entry.grantee);
    END LOOP;
    FOR grant_entry IN
        SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.b2_guard_fixture_epoch()'::regprocedure
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.b2_guard_fixture_epoch() FROM %s CASCADE', grant_entry.grantee);
    END LOOP;

    IF EXISTS (
        SELECT FROM pg_proc WHERE oid = 'public.b2_guard_fixture_epoch()'::regprocedure
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$protect$;

CREATE TABLE public."PaperAssuranceActiveEpoch" (
    "epochId" uuid PRIMARY KEY REFERENCES public."PaperAssuranceEligibilityEpoch"(id)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    "accountId" integer NOT NULL UNIQUE,
    "brokerAccountNumber" text NOT NULL UNIQUE,
    "brokerAccountUuid" uuid NOT NULL UNIQUE
);

CREATE TABLE public."PaperAssuranceEpochEvent" (
    "epochId" uuid PRIMARY KEY REFERENCES public."PaperAssuranceEligibilityEpoch"(id)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    "accountId" integer NOT NULL,
    version integer NOT NULL,
    "expectedPriorVersion" integer NOT NULL,
    disposition text NOT NULL CHECK (disposition = 'TERMINATED'),
    reason text NOT NULL CHECK (reason ~ '[^[:space:]]'),
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now()
);

LOCK TABLE public."PaperAssuranceEligibilityEpoch" IN ACCESS EXCLUSIVE MODE;
CREATE FUNCTION public.b2_guard_epoch_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $guard$
DECLARE
    prior integer;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'B2 epoch events are immutable' USING ERRCODE = '55000';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'B2 epoch termination requires READ COMMITTED' USING ERRCODE = '25000';
    END IF;
    IF NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 fixture identity lock unavailable' USING ERRCODE = '55P03';
    END IF;
    LOCK TABLE public."PaperAssuranceActiveEpoch" IN ROW EXCLUSIVE MODE NOWAIT;
    SELECT e.version INTO prior
    FROM public."PaperAssuranceEligibilityEpoch" e
    JOIN public."PaperAssuranceActiveEpoch" slot ON slot."epochId" = e.id
    WHERE e.id = NEW."epochId" AND e."accountId" = NEW."accountId"
    FOR KEY SHARE OF e NOWAIT FOR UPDATE OF slot NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 epoch is inactive or outside the account' USING ERRCODE = '23514';
    END IF;
    IF NEW."expectedPriorVersion" IS DISTINCT FROM prior THEN
        RAISE EXCEPTION 'B2 epoch version mismatch' USING ERRCODE = '23514';
    END IF;
    NEW.version := prior + 1;
    NEW."recordedAt" := clock_timestamp();
    RETURN NEW;
END;
$guard$;

-- Each transition is justified by immutable history visible in this transaction.
CREATE FUNCTION public.b2_guard_epoch_slot()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $slot$
BEGIN
    IF NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 fixture identity lock unavailable' USING ERRCODE = '55P03';
    END IF;
    IF TG_OP = 'INSERT' THEN
        PERFORM FROM public."PaperAssuranceEligibilityEpoch" e
        JOIN public."PaperAssuranceFixtureIdentity" i ON i."accountId" = e."accountId"
        WHERE e.id = NEW."epochId" AND e."accountId" = NEW."accountId"
          AND i."brokerAccountNumber" = NEW."brokerAccountNumber"
          AND i."brokerAccountUuid" = NEW."brokerAccountUuid"
          AND NOT EXISTS (SELECT FROM public."PaperAssuranceEpochEvent" t WHERE t."epochId" = e.id)
        FOR KEY SHARE OF e, i NOWAIT;
        IF FOUND THEN RETURN NEW; END IF;
    ELSIF TG_OP = 'DELETE' THEN
        IF EXISTS (
            SELECT FROM public."PaperAssuranceEpochEvent" t
            WHERE t."epochId" = OLD."epochId" AND t."accountId" = OLD."accountId"
        ) THEN RETURN OLD; END IF;
    END IF;
    RAISE EXCEPTION 'B2 active slot requires its authoritative epoch transition' USING ERRCODE = '55000';
END;
$slot$;

CREATE FUNCTION public.b2_apply_epoch_slot()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $apply$
BEGIN
    IF TG_RELID = 'public."PaperAssuranceEligibilityEpoch"'::regclass THEN
        INSERT INTO public."PaperAssuranceActiveEpoch"
            ("epochId", "accountId", "brokerAccountNumber", "brokerAccountUuid")
        SELECT NEW.id, NEW."accountId", i."brokerAccountNumber", i."brokerAccountUuid"
        FROM public."PaperAssuranceFixtureIdentity" i WHERE i."accountId" = NEW."accountId";
    ELSIF TG_RELID = 'public."PaperAssuranceEpochEvent"'::regclass THEN
        DELETE FROM public."PaperAssuranceActiveEpoch"
        WHERE "epochId" = NEW."epochId" AND "accountId" = NEW."accountId";
    ELSE
        RAISE EXCEPTION 'Invalid B2 slot trigger binding';
    END IF;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 epoch active projection transition failed' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$apply$;

CREATE TRIGGER "PaperAssuranceEpochEvent_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceEpochEvent"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_epoch_event();
CREATE TRIGGER "PaperAssuranceEpochEvent_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceEpochEvent"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_epoch_event();
CREATE TRIGGER "PaperAssuranceActiveEpoch_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceActiveEpoch"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_epoch_slot();
CREATE TRIGGER "PaperAssuranceActiveEpoch_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceActiveEpoch"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_epoch_slot();
CREATE TRIGGER "PaperAssuranceEligibilityEpoch_apply_slot"
AFTER INSERT ON public."PaperAssuranceEligibilityEpoch"
FOR EACH ROW EXECUTE FUNCTION public.b2_apply_epoch_slot();
CREATE TRIGGER "PaperAssuranceEpochEvent_apply_slot"
AFTER INSERT ON public."PaperAssuranceEpochEvent"
FOR EACH ROW EXECUTE FUNCTION public.b2_apply_epoch_slot();

DO $protect$
DECLARE
    item record;
BEGIN
    FOR item IN
        SELECT DISTINCT c.relname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
            ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        WHERE c.oid IN ('public."PaperAssuranceActiveEpoch"'::regclass, 'public."PaperAssuranceEpochEvent"'::regclass)
          AND acl.grantee <> c.relowner
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE', item.relname, item.grantee);
    END LOOP;
    FOR item IN
        SELECT DISTINCT p.proname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
            ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid IN ('public.b2_guard_epoch_event()'::regprocedure, 'public.b2_guard_epoch_slot()'::regprocedure,
            'public.b2_apply_epoch_slot()'::regprocedure)
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%I() FROM %s CASCADE', item.proname, item.grantee);
    END LOOP;
    IF EXISTS (
        SELECT FROM pg_proc
        WHERE oid IN ('public.b2_guard_epoch_event()'::regprocedure, 'public.b2_guard_epoch_slot()'::regprocedure,
            'public.b2_apply_epoch_slot()'::regprocedure)
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$protect$;

-- Shared episode and scope history, and attempt history

CREATE TABLE public."PaperAssuranceEpisodeHead" (
    "accountId" integer NOT NULL,
    "positionId" integer NOT NULL,
    "securityId" integer NOT NULL,
    "openedAt" timestamp(3) NOT NULL,
    broker text NOT NULL DEFAULT 'alpaca' CHECK (broker = 'alpaca'),
    "episodeEventVersion" integer NOT NULL DEFAULT 0,
    "attemptVersion" integer NOT NULL DEFAULT 0,
    "terminalVersion" integer,
    PRIMARY KEY ("accountId", "positionId", "securityId", "openedAt"),
    CONSTRAINT "PaperAssuranceEpisodeHead_episode_fkey"
        FOREIGN KEY ("positionId", "accountId", "securityId", "openedAt", broker)
        REFERENCES public."TrackedPosition" (id, "tradingAccountId", "securityId", "openedAt", broker)
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE public."PaperAssuranceEpisodeEvent" (
    "accountId" integer NOT NULL,
    "positionId" integer NOT NULL,
    "securityId" integer NOT NULL,
    "openedAt" timestamp(3) NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    kind text NOT NULL CHECK (kind IN ('ATTEMPT', 'HOLD', 'INVALIDATED', 'CLOSURE')),
    PRIMARY KEY ("accountId", "positionId", "securityId", "openedAt", version),
    CONSTRAINT "PaperAssuranceEpisodeEvent_typed_key"
        UNIQUE ("accountId", "positionId", "securityId", "openedAt", version, kind),
    CONSTRAINT "PaperAssuranceEpisodeEvent_head_fkey"
        FOREIGN KEY ("accountId", "positionId", "securityId", "openedAt")
        REFERENCES public."PaperAssuranceEpisodeHead"
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION public.b2_guard_episode_history()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $guard$
DECLARE
    event_kind text;
BEGIN
    IF pg_trigger_depth() <> 2 OR TG_OP NOT IN ('INSERT', 'UPDATE') THEN
        RAISE EXCEPTION 'B2 shared history is trigger-controlled' USING ERRCODE = '55000';
    END IF;
    IF TG_RELID = 'public."PaperAssuranceEpisodeEvent"'::regclass THEN
        IF TG_OP = 'INSERT' THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'B2 shared events are immutable' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW."episodeEventVersion" = 0 AND NEW."attemptVersion" = 0 AND NEW."terminalVersion" IS NULL THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'Invalid B2 episode head initialization' USING ERRCODE = '23514';
    END IF;
    SELECT e.kind INTO STRICT event_kind FROM public."PaperAssuranceEpisodeEvent" e
    WHERE (e."accountId", e."positionId", e."securityId", e."openedAt", e.version) =
        (NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt", NEW."episodeEventVersion");
    IF OLD."terminalVersion" IS NOT NULL
       OR (NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt", NEW.broker) IS DISTINCT FROM
          (OLD."accountId", OLD."positionId", OLD."securityId", OLD."openedAt", OLD.broker)
       OR NEW."episodeEventVersion" <> OLD."episodeEventVersion" + 1
       OR NEW."attemptVersion" <> OLD."attemptVersion" + (event_kind = 'ATTEMPT')::integer
       OR NEW."terminalVersion" IS DISTINCT FROM (CASE WHEN event_kind = 'CLOSURE' THEN NEW."episodeEventVersion" END) THEN
        RAISE EXCEPTION 'Invalid B2 episode head advancement' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$guard$;

CREATE TRIGGER "PaperAssuranceEpisodeHead_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceEpisodeHead"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_episode_history();
CREATE TRIGGER "PaperAssuranceEpisodeHead_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceEpisodeHead"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_episode_history();
CREATE TRIGGER "PaperAssuranceEpisodeEvent_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceEpisodeEvent"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_episode_history();
CREATE TRIGGER "PaperAssuranceEpisodeEvent_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceEpisodeEvent"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_episode_history();

CREATE FUNCTION public.b2_advance_episode(
    account_id integer, position_id integer, security_id integer, opened_at timestamp,
    expected_event integer, expected_attempt integer, event_kind text
)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $advance$
DECLARE
    head public."PaperAssuranceEpisodeHead"%ROWTYPE;
    next_version integer;
BEGIN
    IF pg_trigger_depth() <> 1 OR NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 episode serialization unavailable' USING ERRCODE = '55P03';
    END IF;
    LOCK TABLE public."PaperAssuranceEpisodeHead", public."PaperAssuranceEpisodeEvent"
        IN ROW EXCLUSIVE MODE NOWAIT;
    SELECT * INTO head FROM public."PaperAssuranceEpisodeHead" h
    WHERE (h."accountId", h."positionId", h."securityId", h."openedAt") =
          (account_id, position_id, security_id, opened_at)
    FOR UPDATE NOWAIT;
    IF NOT FOUND THEN
        INSERT INTO public."PaperAssuranceEpisodeHead" ("accountId", "positionId", "securityId", "openedAt")
        VALUES (account_id, position_id, security_id, opened_at)
        RETURNING * INTO head;
        PERFORM FROM public."PaperAssuranceEpisodeHead" h
        WHERE (h."accountId", h."positionId", h."securityId", h."openedAt") =
              (account_id, position_id, security_id, opened_at)
        FOR UPDATE NOWAIT;
    END IF;
    IF head."terminalVersion" IS NOT NULL OR expected_event IS DISTINCT FROM head."episodeEventVersion"
       OR (event_kind = 'ATTEMPT' AND expected_attempt IS DISTINCT FROM head."attemptVersion") THEN
        RAISE EXCEPTION 'B2 episode terminal or version mismatch' USING ERRCODE = '23514';
    END IF;
    next_version := expected_event + 1;
    INSERT INTO public."PaperAssuranceEpisodeEvent" ("accountId", "positionId", "securityId", "openedAt", version, kind)
    VALUES (account_id, position_id, security_id, opened_at, next_version, event_kind);
    UPDATE public."PaperAssuranceEpisodeHead" h SET
        "episodeEventVersion" = next_version,
        "attemptVersion" = head."attemptVersion" + (event_kind = 'ATTEMPT')::integer,
        "terminalVersion" = CASE WHEN event_kind = 'CLOSURE' THEN next_version END
    WHERE (h."accountId", h."positionId", h."securityId", h."openedAt") =
          (account_id, position_id, security_id, opened_at);
    RETURN next_version;
END;
$advance$;

CREATE TABLE public."PaperAssuranceScopeEvent" (
    "scopeKey" text NOT NULL,
    version integer NOT NULL,
    "expectedPriorVersion" integer NOT NULL,
    "expectedEpisodeEventVersion" integer,
    "episodeEventVersion" integer,
    "accountId" integer NOT NULL,
    "epochId" uuid REFERENCES public."PaperAssuranceEligibilityEpoch"(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    "positionId" integer,
    "securityId" integer,
    "openedAt" timestamp(3),
    kind text NOT NULL CHECK (kind IN ('HOLD', 'INVALIDATED')),
    reason text NOT NULL CHECK (reason ~ '[^[:space:]]'),
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    PRIMARY KEY ("scopeKey", version),
    CONSTRAINT "PaperAssuranceScopeEvent_shared_event_fkey"
        FOREIGN KEY ("accountId", "positionId", "securityId", "openedAt", "episodeEventVersion", kind)
        REFERENCES public."PaperAssuranceEpisodeEvent" ("accountId", "positionId", "securityId", "openedAt", version, kind)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CHECK (
        ("positionId" IS NULL AND "securityId" IS NULL AND "openedAt" IS NULL)
        OR ("positionId" IS NOT NULL AND "securityId" IS NOT NULL AND "openedAt" IS NOT NULL AND "epochId" IS NULL)
    )
);

CREATE FUNCTION public.b2_guard_scope_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $event$
DECLARE
    prior integer;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'B2 scope history is immutable' USING ERRCODE = '55000';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'B2 scope events require READ COMMITTED' USING ERRCODE = '25000';
    END IF;
    IF NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 fixture identity lock unavailable' USING ERRCODE = '55P03';
    END IF;
    PERFORM FROM public."TradingAccount" a
    WHERE a.id = NEW."accountId" AND a.broker = 'ALPACA' AND a.environment = 'PAPER'
    FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 event requires an exact PAPER account' USING ERRCODE = '23514';
    END IF;

    IF NEW."positionId" IS NOT NULL THEN
        IF NEW."epochId" IS NOT NULL OR NEW."securityId" IS NULL
           OR NEW."openedAt" IS NULL OR NOT isfinite(NEW."openedAt") THEN
            RAISE EXCEPTION 'Invalid B2 episode event scope' USING ERRCODE = '23514';
        END IF;
        PERFORM FROM public."Security" s WHERE s.id = NEW."securityId" FOR KEY SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 episode event Security is missing' USING ERRCODE = '23514';
        END IF;
        IF NOT pg_try_advisory_xact_lock(hashtextextended(
            'entry-exposure:' || NEW."accountId" || ':' || NEW."securityId", 0)) THEN
            RAISE EXCEPTION 'B2 fixture exposure lock unavailable' USING ERRCODE = '55P03';
        END IF;
        PERFORM FROM public."TrackedPosition" p
        WHERE p.id = NEW."positionId" AND p."tradingAccountId" = NEW."accountId"
          AND p."securityId" = NEW."securityId" AND p."openedAt" = NEW."openedAt" AND p.broker = 'alpaca'
        FOR SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 event episode binding mismatch' USING ERRCODE = '23514';
        END IF;
        NEW."scopeKey" := 'episode:' || NEW."accountId" || ':' || NEW."securityId" || ':' || NEW."positionId" || ':' ||
            (extract(epoch FROM NEW."openedAt" - timestamp '1970-01-01 00:00:00') * 1000000)::bigint;
    ELSIF NEW."epochId" IS NOT NULL THEN
        PERFORM FROM public."PaperAssuranceEligibilityEpoch" e
        JOIN public."PaperAssuranceActiveEpoch" slot ON slot."epochId" = e.id
        WHERE e.id = NEW."epochId" AND e."accountId" = NEW."accountId"
        FOR KEY SHARE OF e, slot NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 event epoch is inactive or outside the account' USING ERRCODE = '23514';
        END IF;
        NEW."scopeKey" := 'epoch:' || NEW."epochId";
    ELSE
        NEW."scopeKey" := 'account:' || NEW."accountId";
    END IF;

    SELECT coalesce(max(version), 0) INTO prior
    FROM public."PaperAssuranceScopeEvent" WHERE "scopeKey" = NEW."scopeKey";
    IF NEW."expectedPriorVersion" IS DISTINCT FROM prior THEN
        RAISE EXCEPTION 'B2 scope event version mismatch' USING ERRCODE = '23514';
    END IF;
    NEW.version := prior + 1;
    IF NEW."positionId" IS NOT NULL THEN
        NEW."episodeEventVersion" := public.b2_advance_episode(
            NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt",
            NEW."expectedEpisodeEventVersion", NULL, NEW.kind);
    ELSE
        NEW."episodeEventVersion" := NULL;
        NEW."expectedEpisodeEventVersion" := NULL;
    END IF;
    NEW."recordedAt" := clock_timestamp();
    RETURN NEW;
END;
$event$;

CREATE TRIGGER "PaperAssuranceScopeEvent_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceScopeEvent"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_scope_event();
CREATE TRIGGER "PaperAssuranceScopeEvent_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceScopeEvent"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_scope_event();

DO $protect$
DECLARE
    grantee_name text;
    relation_name text;
    signature regprocedure;
BEGIN
    FOR relation_name, grantee_name IN
        SELECT DISTINCT c.relname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        WHERE c.oid IN ('public."PaperAssuranceScopeEvent"'::regclass,
                        'public."PaperAssuranceEpisodeHead"'::regclass,
                        'public."PaperAssuranceEpisodeEvent"'::regclass) AND acl.grantee <> c.relowner
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE', relation_name, grantee_name);
    END LOOP;
    FOR signature, grantee_name IN
        SELECT DISTINCT p.oid::regprocedure, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid IN ('public.b2_guard_scope_event()'::regprocedure,
                        'public.b2_guard_episode_history()'::regprocedure,
                        'public.b2_advance_episode(integer,integer,integer,timestamp,integer,integer,text)'::regprocedure)
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s CASCADE', signature, grantee_name);
    END LOOP;
    IF EXISTS (
        SELECT FROM pg_proc WHERE oid = 'public.b2_guard_scope_event()'::regprocedure
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$protect$;

CREATE TABLE public."PaperAssuranceAttempt" (
    "accountId" integer NOT NULL,
    "positionId" integer NOT NULL,
    "securityId" integer NOT NULL,
    "openedAt" timestamp(3) NOT NULL,
    version integer NOT NULL,
    "expectedPriorVersion" integer NOT NULL,
    "expectedEpisodeEventVersion" integer NOT NULL,
    "episodeEventVersion" integer NOT NULL,
    "episodeEventKind" text NOT NULL DEFAULT 'ATTEMPT' CHECK ("episodeEventKind" = 'ATTEMPT'),
    "epochId" uuid NOT NULL REFERENCES public."PaperAssuranceEligibilityEpoch"(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    "epochVersion" integer NOT NULL,
    "orderIntentId" integer NOT NULL,
    "brokerOrderId" integer NOT NULL,
    "exposureClaimId" integer NOT NULL,
    "policyVersion" integer NOT NULL,
    "policyDigest" bytea NOT NULL,
    "assumptionVersion" integer NOT NULL,
    "assumptionDigest" bytea NOT NULL,
    "b1AttemptId" uuid NOT NULL,
    "b1ObservationVersion" bigint NOT NULL,
    "b1ContractVersion" integer NOT NULL,
    "rawGeneration" bigint NOT NULL,
    "localDigest" bytea,
    outcome text NOT NULL CONSTRAINT "PaperAssuranceAttempt_outcome_check" CHECK (outcome IN ('FAILED', 'REJECTED', 'QUALIFIED')),
    "historicallyAdmissible" boolean NOT NULL,
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    "expiresAt" timestamptz(6) NOT NULL,
    CONSTRAINT "PaperAssuranceAttempt_pkey" PRIMARY KEY ("accountId", "positionId", "securityId", "openedAt", version),
    CONSTRAINT "PaperAssuranceAttempt_shared_event_fkey"
        FOREIGN KEY ("accountId", "positionId", "securityId", "openedAt", "episodeEventVersion", "episodeEventKind")
        REFERENCES public."PaperAssuranceEpisodeEvent" ("accountId", "positionId", "securityId", "openedAt", version, kind)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT "PaperAssuranceAttempt_policyVersion_policyDigest_fkey"
        FOREIGN KEY ("policyVersion", "policyDigest") REFERENCES public."PaperAssurancePolicyVersion" (version, digest)
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION public.b2_guard_attempt_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $attempt$
DECLARE
    epoch_authorized boolean;
    lifetime_ms integer;
    observation_age_ms integer;
    observed_at timestamp;
    binding public."PaperAssuranceEligibilityEpoch"%ROWTYPE;
    identity_key bigint;
    refusal text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'B2 attempts are immutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.outcome IS NULL OR NEW.outcome NOT IN ('FAILED', 'REJECTED', 'QUALIFIED') THEN
        RAISE EXCEPTION 'Unknown B2 attempt outcome' USING ERRCODE = '23514';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'B2 attempts require READ COMMITTED' USING ERRCODE = '25000';
    END IF;
    IF NEW.outcome = 'QUALIFIED' THEN
        LOCK TABLE
            public."BrokerActivity", public."BrokerOrder", public."EntryExposureClaim",
            public."EntryExposureClaimEvent", public."ExternalSignalBrokerDispatchConsumption",
            public."ExternalSignalBrokerSendPermission", public."ExternalSignalBrokerSendResolution",
            public."MarketPolicyBrokerDispatchConsumption", public."MarketPolicyBrokerDispatchDecision",
            public."OrderIntent", public."OrderIntentBrokerPostOpportunity", public."PositionExitState",
            public."Security", public."Subscription", public."TrackedPosition",
            public."TradingAccount", public."TradingAccountCredential", public."TradingAccountSubscription"
            IN SHARE ROW EXCLUSIVE MODE NOWAIT;
        LOCK TABLE
            public."ExternalSignalBrokerWorkerClaim",
            public."ExternalSignalDispatchFence",
            public."ExternalSignalEntryExecutionObligation",
            public."ExternalSignalTradeCycleAccount",
            public."MarketPolicyBrokerUnenforcedDispatch",
            public."OrderIntentBrokerOpportunityEvent",
            public."OrderIntentMarketPolicyEnforcementObligation"
            IN SHARE ROW EXCLUSIVE MODE NOWAIT;
        IF NOT pg_try_advisory_xact_lock(4212, 1) THEN
            RAISE EXCEPTION 'B2 policy definition lock unavailable' USING ERRCODE = '55P03';
        END IF;
    END IF;
    IF NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 fixture identity lock unavailable' USING ERRCODE = '55P03';
    END IF;

    IF NEW.outcome = 'QUALIFIED' THEN
        PERFORM FROM public."TradingAccount" a
        WHERE a.id = NEW."accountId" AND a.broker = 'ALPACA' AND a.environment = 'PAPER'
        FOR NO KEY UPDATE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 attempt requires an exact PAPER account' USING ERRCODE = '23514';
        END IF;

        SELECT e.* INTO binding FROM public."PaperAssuranceEligibilityEpoch" e WHERE e.id = NEW."epochId";
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 attempt epoch binding mismatch' USING ERRCODE = '23514';
        END IF;
        FOR identity_key IN
            SELECT DISTINCT key FROM unnest(ARRAY[
                hashtextextended('b2:alpaca:paper:number:' || binding."brokerAccountNumber", 0),
                hashtextextended('b2:alpaca:paper:uuid:' || binding."brokerAccountUuid"::text, 0)
            ]) keys(key) ORDER BY key
        LOOP
            IF NOT pg_try_advisory_xact_lock(identity_key) THEN
                RAISE EXCEPTION 'B2 canonical broker identity lock unavailable' USING ERRCODE = '55P03';
            END IF;
        END LOOP;
    ELSE
        PERFORM FROM public."TradingAccount" a
        WHERE a.id = NEW."accountId" AND a.broker = 'ALPACA' AND a.environment = 'PAPER'
        FOR KEY SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 attempt requires an exact PAPER account' USING ERRCODE = '23514';
        END IF;
    END IF;
    PERFORM FROM public."Security" s WHERE s.id = NEW."securityId" FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt Security is missing' USING ERRCODE = '23514';
    END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(
        'entry-exposure:' || NEW."accountId" || ':' || NEW."securityId", 0)) THEN
        RAISE EXCEPTION 'B2 fixture exposure lock unavailable' USING ERRCODE = '55P03';
    END IF;
    PERFORM FROM public."TrackedPosition" position
    WHERE position.id = NEW."positionId" AND position."tradingAccountId" = NEW."accountId"
      AND position."securityId" = NEW."securityId" AND position."openedAt" = NEW."openedAt"
      AND position.broker = 'alpaca'
    FOR SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt episode binding mismatch' USING ERRCODE = '23514';
    END IF;
    PERFORM FROM public."OrderIntent" intent
    WHERE intent.id = NEW."orderIntentId" AND intent."tradingAccountId" = NEW."accountId"
      AND intent."trackedPositionId" = NEW."positionId"
    FOR SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt intent binding mismatch' USING ERRCODE = '23514';
    END IF;
    PERFORM FROM public."EntryExposureClaim" claim
    WHERE claim.id = NEW."exposureClaimId" AND claim."tradingAccountId" = NEW."accountId"
      AND claim."securityId" = NEW."securityId" AND claim."trackedPositionId" = NEW."positionId"
      AND claim."orderIntentId" = NEW."orderIntentId"
    FOR SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt claim binding mismatch' USING ERRCODE = '23514';
    END IF;
    PERFORM FROM public."BrokerOrder" broker_order
    WHERE broker_order.id = NEW."brokerOrderId" AND broker_order."tradingAccountId" = NEW."accountId"
      AND broker_order."securityId" = NEW."securityId" AND broker_order."trackedPositionId" = NEW."positionId"
      AND broker_order."orderIntentId" = NEW."orderIntentId" AND broker_order.broker = 'alpaca'
    FOR SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt order binding mismatch' USING ERRCODE = '23514';
    END IF;
    SELECT e."publicationEligible" INTO epoch_authorized
    FROM public."PaperAssuranceEligibilityEpoch" e
    JOIN public."PaperAssuranceActiveEpoch" slot ON slot."epochId" = e.id
    WHERE e.id = NEW."epochId" AND e.version = NEW."epochVersion"
      AND e."accountId" = NEW."accountId" AND e."securityId" = NEW."securityId"
      AND e."assumptionVersion" = NEW."assumptionVersion" AND e."assumptionDigest" = NEW."assumptionDigest"
    FOR KEY SHARE OF e, slot NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt epoch binding mismatch' USING ERRCODE = '23514';
    END IF;
    SELECT policy."maxProofLifetimeMs", policy."maxObservationAgeMs" INTO lifetime_ms, observation_age_ms
    FROM public."PaperAssurancePolicyVersion" policy
    WHERE policy.version = NEW."policyVersion" AND policy.digest = NEW."policyDigest"
      AND policy."assumptionVersion" = NEW."assumptionVersion"
      AND policy."assumptionDigest" = NEW."assumptionDigest"
    FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 attempt policy binding mismatch' USING ERRCODE = '23514';
    END IF;

    IF NOT pg_try_advisory_xact_lock(hashtextextended('b1-evidence:' || NEW."accountId", 0)) THEN
        RAISE EXCEPTION 'B2 fixture B1 generation lock unavailable' USING ERRCODE = '55P03';
    END IF;
    IF NOT EXISTS (
        SELECT FROM public."PositionQuantityObservation" o
        JOIN public."PositionQuantityDiagnostic" d ON d."positionId" = o."positionId"
        JOIN public."BrokerEvidenceAttempt" a ON a.id = o."attemptId"
        JOIN public."PaperAssuranceFixtureIdentity" i ON i."accountId" = d."accountId"
        WHERE d."positionId" = NEW."positionId" AND d."accountId" = NEW."accountId"
          AND d."securityId" = NEW."securityId" AND d."openedAt" = NEW."openedAt"
          AND d.broker = 'alpaca' AND d.namespace = 'ALPACA_TRADING' AND d.environment = 'PAPER'
          AND a."accountId" = d."accountId" AND a.namespace = d.namespace AND a.environment = d.environment
          AND a."brokerAccountId" = i."brokerAccountNumber"
          AND o."attemptId" = NEW."b1AttemptId" AND o.version = NEW."b1ObservationVersion"
          AND o."contractVersion" = NEW."b1ContractVersion" AND o.generation = NEW."rawGeneration"
    ) OR NEW."rawGeneration" IS DISTINCT FROM (
        SELECT coalesce(max(g.version), 0) FROM public."BrokerEvidenceGeneration" g WHERE g."accountId" = NEW."accountId"
    ) THEN
        RAISE EXCEPTION 'B2 attempt B1 evidence binding mismatch' USING ERRCODE = '23514';
    END IF;

    NEW."episodeEventKind" := 'ATTEMPT';
    NEW."episodeEventVersion" := public.b2_advance_episode(
        NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt",
        NEW."expectedEpisodeEventVersion", NEW."expectedPriorVersion", NEW."episodeEventKind");
    NEW.version := NEW."expectedPriorVersion" + 1;
    NEW."localDigest" := NULL;
    NEW."recordedAt" := clock_timestamp();
    NEW."expiresAt" := NEW."recordedAt" + lifetime_ms * interval '1 millisecond';
    NEW."historicallyAdmissible" := false;
    IF NEW.outcome = 'QUALIFIED' THEN
        SELECT o."observedAt" INTO STRICT observed_at FROM public."PositionQuantityObservation" o
        WHERE o."positionId" = NEW."positionId" AND o.version = NEW."b1ObservationVersion";
        NEW."expiresAt" := least(NEW."expiresAt",
            (observed_at AT TIME ZONE 'UTC') + observation_age_ms * interval '1 millisecond');
        NEW."localDigest" := public.b2_local_digest(
            NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt", NEW."epochId");
        refusal := public.b2_proof_failure(NEW, NEW."recordedAt");
        IF refusal IS NOT NULL THEN
            RAISE EXCEPTION 'B2 proof fence refused: %', refusal USING ERRCODE = '23514';
        END IF;
        IF clock_timestamp() >= NEW."expiresAt" THEN
            RAISE EXCEPTION 'B2 proof fence refused: EXPIRED' USING ERRCODE = '23514';
        END IF;
        NEW."historicallyAdmissible" := epoch_authorized AND public.b2_publication_authorized();
    END IF;
    RETURN NEW;
END;
$attempt$;

CREATE TRIGGER "PaperAssuranceAttempt_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceAttempt"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_attempt_history();
CREATE TRIGGER "PaperAssuranceAttempt_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceAttempt"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_attempt_history();

DO $protect$
DECLARE
    grantee_name text;
BEGIN
    FOR grantee_name IN
        SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        WHERE c.oid = 'public."PaperAssuranceAttempt"'::regclass AND acl.grantee <> c.relowner
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public."PaperAssuranceAttempt" FROM %s CASCADE', grantee_name);
    END LOOP;
    FOR grantee_name IN
        SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                             ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.b2_guard_attempt_history()'::regprocedure AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.b2_guard_attempt_history() FROM %s CASCADE', grantee_name);
    END LOOP;
    IF EXISTS (
        SELECT FROM pg_proc WHERE oid = 'public.b2_guard_attempt_history()'::regprocedure
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$protect$;

-- Local evidence projections and frozen proof validation

CREATE FUNCTION public.b2_binary64(value double precision)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $binary$
BEGIN
    IF value IN ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision) THEN
        RAISE EXCEPTION 'Nonfinite B2 binary64 value' USING ERRCODE = '22003';
    END IF;
    RETURN float8send(CASE WHEN value = 0 THEN 0::double precision ELSE value END);
END;
$binary$;

CREATE FUNCTION public.b2_utc_microseconds(value timestamp)
RETURNS bytea
LANGUAGE sql
IMMUTABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $timestamp$
    SELECT int8send((extract(epoch FROM value - timestamp '1970-01-01 00:00:00') * 1000000)::bigint)
$timestamp$;

-- Configuration component. Positions, delivery and claim evidence belong to
-- separate components and cannot be inferred from these assignment rows.
CREATE FUNCTION public.b2_account_configuration(account_id integer, epoch_id uuid)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $configuration$
    SELECT public.b2_frame(convert_to('B2_ACCOUNT_CONFIGURATION_V1', 'UTF8')) ||
        public.b2_frame(int4send(a.id)) ||
        public.b2_frame(int4send(a."accountHolderUserId")) ||
        public.b2_frame(convert_to(a.broker::text, 'UTF8')) ||
        public.b2_frame(convert_to(a.environment::text, 'UTF8')) ||
        public.b2_frame(convert_to(a.status::text, 'UTF8')) ||
        public.b2_frame(convert_to(a."brokerAccountId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(a."brokerAccountStatus"::text, 'UTF8')) ||
        public.b2_frame(boolsend(a."tradingEnabled")) ||
        public.b2_frame(boolsend(a."killSwitchEnabled")) ||
        public.b2_frame(boolsend(a."tradingBlocked")) ||
        public.b2_frame(public.b2_binary64(a."maxDeployableNotional")) ||
        public.b2_frame(convert_to(a."baseCurrency"::text, 'UTF8')) ||
        public.b2_frame(public.b2_credential_projection(a.id, e."configurationRevision")) ||
        public.b2_frame(assignments.encoded)
    FROM public."TradingAccount" a
    JOIN public."PaperAssuranceEligibilityEpoch" e ON e."accountId" = a.id AND e.id = epoch_id
    CROSS JOIN LATERAL (
        SELECT coalesce(string_agg(public.b2_frame(projected.row_bytes), ''::bytea ORDER BY projected.id), ''::bytea) AS encoded
        FROM (
            SELECT assignment.id, public.b2_frame(int4send(assignment.id)) ||
        public.b2_frame(int4send(assignment."tradingAccountId")) ||
        public.b2_frame(int4send(assignment."subscriptionId")) ||
        public.b2_frame(int4send(assignment."routingStrategyId")) ||
        public.b2_frame(int4send(assignment."routingSecurityId")) ||
        public.b2_frame(int4send(assignment."allocationId")) ||
        public.b2_frame(boolsend(assignment.enabled)) ||
        public.b2_frame(boolsend(assignment."entriesEnabled")) ||
        public.b2_frame(boolsend(assignment."exitsEnabled")) ||
        public.b2_frame(convert_to(assignment."sizingType"::text, 'UTF8')) ||
        public.b2_frame(public.b2_binary64(assignment."fixedQty")) ||
        public.b2_frame(public.b2_binary64(assignment."maxPositionNotional")) ||
        public.b2_frame(public.b2_binary64(assignment."reservedNotional")) ||
        public.b2_frame(int4send(subscription.id)) ||
        public.b2_frame(int4send(subscription."strategyId")) ||
        public.b2_frame(int4send(subscription."securityId")) ||
        public.b2_frame(boolsend(subscription.enabled)) ||
        public.b2_frame(int4send(security.id)) ||
        public.b2_frame(convert_to(security.symbol::text, 'UTF8')) ||
        public.b2_frame(convert_to(security."assetType"::text, 'UTF8')) ||
        public.b2_frame(boolsend(security.enabled)) AS row_bytes
            FROM public."TradingAccountSubscription" assignment
            JOIN public."Subscription" subscription ON subscription.id = assignment."subscriptionId"
              AND subscription."strategyId" = assignment."routingStrategyId"
              AND subscription."securityId" = assignment."routingSecurityId"
            JOIN public."Security" security ON security.id = subscription."securityId"
            WHERE assignment."tradingAccountId" = a.id
        ) projected
    ) assignments
    WHERE a.id = account_id
$configuration$;

CREATE FUNCTION public.b2_position_projection(account_id integer, position_id integer)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $position$
    SELECT public.b2_frame(convert_to('B2_POSITION_PROJECTION_V1', 'UTF8')) ||
        public.b2_frame(int4send(p.id)) ||
        public.b2_frame(int4send(p."tradingAccountId")) ||
        public.b2_frame(int4send(p."tradingAccountSubscriptionId")) ||
        public.b2_frame(int4send(p."subscriptionId")) ||
        public.b2_frame(int4send(p."securityId")) ||
        public.b2_frame(convert_to(p.broker::text, 'UTF8')) ||
        public.b2_frame(convert_to(p.symbol::text, 'UTF8')) ||
        public.b2_frame(convert_to(p.side::text, 'UTF8')) ||
        public.b2_frame(public.b2_binary64(p.qty)) ||
        public.b2_frame(convert_to(p.status::text, 'UTF8')) ||
        public.b2_frame(public.b2_utc_microseconds(p."openedAt")) ||
        public.b2_frame(public.b2_utc_microseconds(p."closedAt")) ||
        public.b2_frame(convert_to(p."lifecycleAuthorityAtCreation"::text, 'UTF8')) ||
        public.b2_frame(convert_to(p."trailingStopOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(p."trailingStopClientOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(p."trailingStopStatus"::text, 'UTF8')) ||
        public.b2_frame(int4send(exit_state.id)) ||
        public.b2_frame(convert_to(exit_state."exitManagementModeSnapshot"::text, 'UTF8')) ||
        public.b2_frame(convert_to(exit_state.status::text, 'UTF8')) ||
        public.b2_frame(convert_to(exit_state."trailBroker"::text, 'UTF8')) ||
        public.b2_frame(convert_to(exit_state."trailBrokerOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(exit_state."trailClientOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(exit_state."trailOrderStatus"::text, 'UTF8'))
    FROM public."TrackedPosition" p
    LEFT JOIN public."PositionExitState" exit_state ON exit_state."trackedPositionId" = p.id
    WHERE p.id = position_id AND p."tradingAccountId" IS NOT DISTINCT FROM account_id
$position$;

CREATE FUNCTION public.b2_epoch_projection(account_id integer, epoch_id uuid)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $epoch$
    SELECT public.b2_frame(convert_to('B2_EPOCH_PROJECTION_V1', 'UTF8')) ||
        public.b2_frame(uuid_send(e.id)) ||
        public.b2_frame(int4send(e."accountId")) ||
        public.b2_frame(convert_to(e.namespace::text, 'UTF8')) ||
        public.b2_frame(convert_to(e.environment::text, 'UTF8')) ||
        public.b2_frame(convert_to(e.endpoint::text, 'UTF8')) ||
        public.b2_frame(int4send(e."credentialId")) ||
        public.b2_frame(convert_to(e."credentialFingerprint"::text, 'UTF8')) ||
        public.b2_frame(convert_to(e."configurationRevision"::text, 'UTF8')) ||
        public.b2_frame(int4send(e."assumptionVersion")) ||
        public.b2_frame(e."assumptionDigest") ||
        public.b2_frame(int4send(e."assignmentId")) ||
        public.b2_frame(int4send(e."strategyId")) ||
        public.b2_frame(int4send(e."subscriptionId")) ||
        public.b2_frame(int4send(e."securityId")) ||
        public.b2_frame(convert_to(e."providerAssetId"::text, 'UTF8')) ||
        public.b2_frame(boolsend(e."publicationEligible")) ||
        public.b2_frame(convert_to(identity."brokerAccountNumber"::text, 'UTF8')) ||
        public.b2_frame(uuid_send(identity."brokerAccountUuid")) ||
        public.b2_frame(convert_to(identity."evidenceReference"::text, 'UTF8')) ||
        public.b2_frame(int4send(coalesce(terminal.version, e.version))) ||
        public.b2_frame(uuid_send(slot."epochId")) ||
        public.b2_frame(uuid_send(terminal."epochId")) ||
        public.b2_frame(convert_to(terminal.disposition::text, 'UTF8'))
    FROM public."PaperAssuranceEligibilityEpoch" e
    JOIN public."PaperAssuranceFixtureIdentity" identity ON identity."accountId" = e."accountId"
    LEFT JOIN public."PaperAssuranceActiveEpoch" slot ON slot."epochId" = e.id AND slot."accountId" = e."accountId"
    LEFT JOIN public."PaperAssuranceEpochEvent" terminal ON terminal."epochId" = e.id AND terminal."accountId" = e."accountId"
    WHERE e.id = epoch_id AND e."accountId" = account_id
$epoch$;

DO $protect$
DECLARE
    item record;
    protected oid[] := ARRAY[
            'public.b2_binary64(double precision)'::regprocedure,
            'public.b2_utc_microseconds(timestamp)'::regprocedure,
            'public.b2_account_configuration(integer,uuid)'::regprocedure,
            'public.b2_position_projection(integer,integer)'::regprocedure,
            'public.b2_epoch_projection(integer,uuid)'::regprocedure
    ]::oid[];
BEGIN
    FOR item IN
        SELECT DISTINCT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = ANY (protected) AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM %s CASCADE',
            item.proname, item.arguments, item.grantee);
    END LOOP;
    IF EXISTS (
        SELECT FROM pg_proc WHERE oid = ANY (protected)
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$protect$;

-- Row encoders deliberately take a primary key. The account-wide projection
-- must first resolve all account associations and exclude ambiguous graphs.
CREATE FUNCTION public.b2_provider_decimal(value jsonb)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $decimal$
DECLARE
    text_value text;
BEGIN
    IF value = 'null'::jsonb THEN RETURN NULL; END IF;
    text_value := value #>> '{}';
    IF jsonb_typeof(value) NOT IN ('number', 'string')
        OR text_value !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        RAISE EXCEPTION 'Malformed B2 provider decimal' USING ERRCODE = '22023';
    END IF;
    RETURN convert_to(trim_scale(text_value::numeric)::text, 'UTF8');
END;
$decimal$;

CREATE FUNCTION public.b2_provider_identifier(value jsonb)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $identifier$
BEGIN
    IF value = 'null'::jsonb THEN RETURN NULL; END IF;
    IF jsonb_typeof(value) <> 'string' OR (value #>> '{}') !~ '[^[:space:]]' THEN
        RAISE EXCEPTION 'Malformed B2 provider identifier' USING ERRCODE = '22023';
    END IF;
    RETURN convert_to(value #>> '{}', 'UTF8');
END;
$identifier$;

CREATE FUNCTION public.b2_order_intent_row_projection(row_id integer)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $projection$
    SELECT public.b2_frame(convert_to('B2_ORDER_INTENT_ROW_V1', 'UTF8')) ||
        public.b2_frame(int4send(o.id)) ||
        public.b2_frame(int4send(o."tradingAccountId")) ||
        public.b2_frame(int4send(o."tradingAccountSubscriptionId")) ||
        public.b2_frame(int4send(o."subscriptionId")) ||
        public.b2_frame(convert_to(o."subscriptionKey"::text, 'UTF8')) ||
        public.b2_frame(int4send(o."trackedPositionId")) ||
        public.b2_frame(convert_to(o.source::text, 'UTF8')) ||
        public.b2_frame(convert_to(o.symbol::text, 'UTF8')) ||
        public.b2_frame(convert_to(o.side::text, 'UTF8')) ||
        public.b2_frame(convert_to(o."orderType"::text, 'UTF8')) ||
        public.b2_frame(convert_to(o."timeInForce"::text, 'UTF8')) ||
        public.b2_frame(public.b2_binary64(o.qty)) ||
        public.b2_frame(public.b2_binary64(o.notional)) ||
        public.b2_frame(public.b2_binary64(o."limitPrice")) ||
        public.b2_frame(boolsend(o."extendedHours")) ||
        public.b2_frame(convert_to(o."clientOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(o.status::text, 'UTF8')) ||
        public.b2_frame(convert_to(o."blockReason"::text, 'UTF8')) ||
        public.b2_frame(int4send(o."externalSignalAccountCycleId"))
    FROM public."OrderIntent" o
    WHERE o.id = row_id
$projection$;

CREATE FUNCTION public.b2_broker_order_row_projection(row_id integer)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $projection$
    SELECT public.b2_frame(convert_to('B2_BROKER_ORDER_ROW_V1', 'UTF8')) ||
        public.b2_frame(int4send(o.id)) ||
        public.b2_frame(int4send(o."tradingAccountId")) ||
        public.b2_frame(int4send(o."orderIntentId")) ||
        public.b2_frame(int4send(o."trackedPositionId")) ||
        public.b2_frame(int4send(o."securityId")) ||
        public.b2_frame(convert_to(o.broker::text, 'UTF8')) ||
        public.b2_frame(convert_to(o."brokerOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(o."clientOrderId"::text, 'UTF8')) ||
        public.b2_frame(convert_to(o.symbol::text, 'UTF8')) ||
        public.b2_frame(convert_to(o.side::text, 'UTF8')) ||
        public.b2_frame(convert_to(o.status::text, 'UTF8')) ||
        public.b2_frame(public.b2_provider_decimal(o."rawBrokerJson"->'qty')) ||
        public.b2_frame(public.b2_provider_decimal(o."rawBrokerJson"->'filled_qty')) ||
        public.b2_frame(public.b2_provider_identifier(o."rawBrokerJson"->'asset_id')) ||
        public.b2_frame(public.b2_provider_identifier(o."rawBrokerJson"->'replaces')) ||
        public.b2_frame(public.b2_provider_identifier(o."rawBrokerJson"->'replaced_by'))
    FROM public."BrokerOrder" o
    WHERE o.id = row_id
$projection$;

CREATE FUNCTION public.b2_broker_activity_row_projection(row_id integer)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $projection$
    SELECT public.b2_frame(convert_to('B2_BROKER_ACTIVITY_ROW_V1', 'UTF8')) ||
        public.b2_frame(int4send(a.id)) ||
        public.b2_frame(convert_to(a."activityId"::text, 'UTF8')) ||
        public.b2_frame(int4send(a."tradingAccountId")) ||
        public.b2_frame(convert_to(a.broker::text, 'UTF8')) ||
        public.b2_frame(convert_to(a.mode::text, 'UTF8')) ||
        public.b2_frame(int4send(a."orderIntentId")) ||
        public.b2_frame(convert_to(a."orderId"::text, 'UTF8')) ||
        public.b2_frame(int4send(a."brokerOrderRecordId")) ||
        public.b2_frame(int4send(a."trackedPositionId")) ||
        public.b2_frame(convert_to(a."activityType"::text, 'UTF8')) ||
        public.b2_frame(convert_to(a.side::text, 'UTF8')) ||
        public.b2_frame(public.b2_binary64(a.qty)) ||
        public.b2_frame(public.b2_binary64(a."cumQty")) ||
        public.b2_frame(public.b2_binary64(a."leavesQty")) ||
        public.b2_frame(convert_to(a.symbol::text, 'UTF8')) ||
        public.b2_frame(public.b2_utc_microseconds(a."transactionTime")) ||
        public.b2_frame(int4send(linked_order."securityId")) ||
        public.b2_frame(int4send(linked_position."securityId"))
    FROM public."BrokerActivity" a
    LEFT JOIN public."BrokerOrder" linked_order ON linked_order.id = a."brokerOrderRecordId"
    LEFT JOIN public."TrackedPosition" linked_position ON linked_position.id = a."trackedPositionId"
    WHERE a.id = row_id
$projection$;

CREATE FUNCTION public.b2_claim_row_projection(row_id integer)
RETURNS bytea
LANGUAGE sql
STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $projection$
    SELECT public.b2_frame(convert_to('B2_CLAIM_ROW_V1', 'UTF8')) ||
        public.b2_frame(int4send(c.id)) ||
        public.b2_frame(int4send(c."tradingAccountId")) ||
        public.b2_frame(int4send(c."securityId")) ||
        public.b2_frame(int4send(c."orderIntentId")) ||
        public.b2_frame(int4send(c."trackedPositionId")) ||
        public.b2_frame(convert_to(c."ownerKey"::text, 'UTF8')) ||
        public.b2_frame(convert_to(c.status::text, 'UTF8')) ||
        public.b2_frame(public.b2_utc_microseconds(c."acquiredAt")) ||
        public.b2_frame(public.b2_utc_microseconds(c."releasedAt")) ||
        public.b2_frame(convert_to(c."releaseReason"::text, 'UTF8'))
    FROM public."EntryExposureClaim" c
    WHERE c.id = row_id
$projection$;

DO $protect$
DECLARE
    item record;
    protected oid[] := ARRAY[
        'public.b2_provider_decimal(jsonb)'::regprocedure,
        'public.b2_provider_identifier(jsonb)'::regprocedure,
        'public.b2_order_intent_row_projection(integer)'::regprocedure,
        'public.b2_broker_order_row_projection(integer)'::regprocedure,
        'public.b2_broker_activity_row_projection(integer)'::regprocedure,
        'public.b2_claim_row_projection(integer)'::regprocedure
    ]::oid[];
BEGIN
    FOR item IN
        SELECT DISTINCT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                 ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = ANY (protected) AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM %s CASCADE',
            item.proname, item.arguments, item.grantee);
    END LOOP;
    IF EXISTS (
        SELECT FROM pg_proc WHERE oid = ANY (protected)
          AND ('search_path=pg_catalog, public, pg_temp' = ANY (proconfig)) IS NOT TRUE
    ) THEN
        RAISE EXCEPTION 'B2 application functions still lack the trusted search_path';
    END IF;
END;
$protect$;

-- A local projection can refuse ambiguous evidence. NULL is a refusal, not
-- an empty account. Only typed allowlisted fields enter this owner-only digest.
CREATE FUNCTION public.b2_local_digest(
    account_id integer, position_id integer, security_id integer, opened_at timestamp, epoch_id uuid
)
RETURNS bytea LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
-- Compilation cost must not consume the short fixture proof lifetime.
SET jit = off
AS $digest$
    WITH RECURSIVE nodes(node, account) AS (
        SELECT 'i:' || x.id, x."tradingAccountId" FROM public."OrderIntent" x
        UNION ALL
        SELECT 'p:' || x.id, x."tradingAccountId" FROM public."TrackedPosition" x
        UNION ALL
        SELECT 'o:' || x.id, x."tradingAccountId" FROM public."BrokerOrder" x
        UNION ALL
        SELECT 'a:' || x.id, x."tradingAccountId" FROM public."BrokerActivity" x
        UNION ALL
        SELECT 'c:' || x.id, x."tradingAccountId" FROM public."EntryExposureClaim" x
        UNION ALL
        SELECT 's:' || x.id, x."tradingAccountId" FROM public."ExternalSignalBrokerSendPermission" x
        UNION ALL
        SELECT 'r:' || x.id, NULL::integer FROM public."ExternalSignalBrokerSendResolution" x
        UNION ALL
        SELECT 't:' || x.id, NULL::integer FROM public."ExternalSignalBrokerDispatchConsumption" x
        UNION ALL
        SELECT 'm:' || x.id, NULL::integer FROM public."MarketPolicyBrokerDispatchConsumption" x
        UNION ALL
        SELECT 'b:' || x.id, x."tradingAccountId" FROM public."OrderIntentBrokerPostOpportunity" x
        UNION ALL
        SELECT 'assignment:' || x.id, x."tradingAccountId" FROM public."TradingAccountSubscription" x
        UNION ALL
        SELECT 'd:' || x.id, x."tradingAccountId" FROM public."MarketPolicyBrokerDispatchDecision" x
        UNION ALL
        SELECT 'u:' || x.id, x."tradingAccountId" FROM public."MarketPolicyBrokerUnenforcedDispatch" x
        UNION ALL
        SELECT 'ce:' || x.id, x."externalSignalTradingAccountId" FROM public."EntryExposureClaimEvent" x
        UNION ALL
        SELECT 'be:' || x.id, NULL::integer FROM public."OrderIntentBrokerOpportunityEvent" x
        UNION ALL
        SELECT 'cycle:' || x."id", x."tradingAccountId" FROM public."ExternalSignalTradeCycleAccount" x
        UNION ALL
        SELECT 'eo:' || x."id", NULL::integer FROM public."ExternalSignalEntryExecutionObligation" x
        UNION ALL
        SELECT 'wc:' || x."id", NULL::integer FROM public."ExternalSignalBrokerWorkerClaim" x
        UNION ALL
        SELECT 'f:' || x."orderIntentId", NULL::integer FROM public."ExternalSignalDispatchFence" x
        UNION ALL
        SELECT 'mo:' || x."id", x."tradingAccountId" FROM public."OrderIntentMarketPolicyEnforcementObligation" x
    ), stored_links(origin, destination) AS (
        SELECT 'i:' || x.id, 'p:' || x."trackedPositionId" FROM public."OrderIntent" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 'o:' || x.id, 'i:' || x."orderIntentId" FROM public."BrokerOrder" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'o:' || x.id, 'p:' || x."trackedPositionId" FROM public."BrokerOrder" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 'a:' || x.id, 'i:' || x."orderIntentId" FROM public."BrokerActivity" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'a:' || x.id, 'o:' || x."brokerOrderRecordId" FROM public."BrokerActivity" x
        WHERE x."brokerOrderRecordId" IS NOT NULL
        UNION ALL
        SELECT 'a:' || x.id, 'p:' || x."trackedPositionId" FROM public."BrokerActivity" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 'c:' || x.id, 'i:' || x."orderIntentId" FROM public."EntryExposureClaim" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'c:' || x.id, 'p:' || x."trackedPositionId" FROM public."EntryExposureClaim" x
        WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 'i:' || x."orderIntentId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 't:' || x."tradingViewDispatchConsumptionId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."tradingViewDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 'm:' || x."marketPolicyDispatchConsumptionId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."marketPolicyDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 's:' || x.id, 'c:' || x."entryExposureClaimId" FROM public."ExternalSignalBrokerSendPermission" x
        WHERE x."entryExposureClaimId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 'i:' || x."orderIntentId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 's:' || x."permissionId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."permissionId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 't:' || x."tradingViewDispatchConsumptionId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."tradingViewDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 'r:' || x.id, 'm:' || x."marketPolicyDispatchConsumptionId" FROM public."ExternalSignalBrokerSendResolution" x
        WHERE x."marketPolicyDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 't:' || x.id, 'i:' || x."orderIntentId" FROM public."ExternalSignalBrokerDispatchConsumption" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 't:' || x.id, 'm:' || x."marketPolicyDispatchConsumptionId" FROM public."ExternalSignalBrokerDispatchConsumption" x
        WHERE x."marketPolicyDispatchConsumptionId" IS NOT NULL
        UNION ALL
        SELECT 't:' || x.id, 'b:' || x."brokerPostOpportunityId" FROM public."ExternalSignalBrokerDispatchConsumption" x
        WHERE x."brokerPostOpportunityId" IS NOT NULL
        UNION ALL
        SELECT 'm:' || x.id, 'i:' || x."orderIntentId" FROM public."MarketPolicyBrokerDispatchConsumption" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'm:' || x.id, 'b:' || x."brokerPostOpportunityId" FROM public."MarketPolicyBrokerDispatchConsumption" x
        WHERE x."brokerPostOpportunityId" IS NOT NULL
        UNION ALL
        SELECT 'b:' || x.id, 'i:' || x."orderIntentId" FROM public."OrderIntentBrokerPostOpportunity" x
        WHERE x."orderIntentId" IS NOT NULL
        UNION ALL
        SELECT 'i:' || x.id, 'assignment:' || x."tradingAccountSubscriptionId"
        FROM public."OrderIntent" x WHERE x."tradingAccountSubscriptionId" IS NOT NULL
        UNION ALL
        SELECT 'p:' || x.id, 'assignment:' || x."tradingAccountSubscriptionId"
        FROM public."TrackedPosition" x WHERE x."tradingAccountSubscriptionId" IS NOT NULL
        UNION ALL
        SELECT 'b:' || x.id, 'assignment:' || x."accountSubscriptionId"
        FROM public."OrderIntentBrokerPostOpportunity" x
        UNION ALL
        SELECT 'a:' || a.id, 'o:' || o.id
        FROM public."BrokerActivity" a
        JOIN public."BrokerOrder" o ON o."brokerOrderId" = a."orderId" AND o.broker = a.broker
          AND o."tradingAccountId" = a."tradingAccountId"
        WHERE a."brokerOrderRecordId" IS NULL AND a.mode = 'paper'
        UNION ALL SELECT 'd:' || x.id, 'i:' || x."orderIntentId"
        FROM public."MarketPolicyBrokerDispatchDecision" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'd:' || x.id, 'assignment:' || x."accountSubscriptionId"
        FROM public."MarketPolicyBrokerDispatchDecision" x WHERE x."accountSubscriptionId" IS NOT NULL
        UNION ALL SELECT 'u:' || x.id, 'i:' || x."orderIntentId"
        FROM public."MarketPolicyBrokerUnenforcedDispatch" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'u:' || x.id, 'assignment:' || x."accountSubscriptionId"
        FROM public."MarketPolicyBrokerUnenforcedDispatch" x WHERE x."accountSubscriptionId" IS NOT NULL
        UNION ALL SELECT 'u:' || x.id, 'b:' || x."brokerPostOpportunityId"
        FROM public."MarketPolicyBrokerUnenforcedDispatch" x WHERE x."brokerPostOpportunityId" IS NOT NULL
        UNION ALL SELECT 'ce:' || x.id, 'c:' || x."claimId"
        FROM public."EntryExposureClaimEvent" x WHERE x."claimId" IS NOT NULL
        UNION ALL SELECT 'ce:' || x.id, 'r:' || x."externalSignalBrokerSendResolutionId"
        FROM public."EntryExposureClaimEvent" x WHERE x."externalSignalBrokerSendResolutionId" IS NOT NULL
        UNION ALL SELECT 'ce:' || x.id, 's:' || x."externalSignalBrokerSendPermissionId"
        FROM public."EntryExposureClaimEvent" x WHERE x."externalSignalBrokerSendPermissionId" IS NOT NULL
        UNION ALL SELECT 'ce:' || x.id, 'i:' || x."externalSignalOrderIntentId"
        FROM public."EntryExposureClaimEvent" x WHERE x."externalSignalOrderIntentId" IS NOT NULL
        UNION ALL SELECT 'be:' || x.id, 'i:' || x."orderIntentId"
        FROM public."OrderIntentBrokerOpportunityEvent" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'be:' || x.id, 'b:' || x."opportunityId"
        FROM public."OrderIntentBrokerOpportunityEvent" x WHERE x."opportunityId" IS NOT NULL
        UNION ALL SELECT 'm:' || x.id, 'd:' || x."decisionId"
        FROM public."MarketPolicyBrokerDispatchConsumption" x
        UNION ALL SELECT 's:' || x.id, 'd:' || x."marketPolicyDispatchDecisionId"
        FROM public."ExternalSignalBrokerSendPermission" x

        UNION ALL SELECT 'cycle:' || x."id", 'i:' || x."entryOrderIntentId"
        FROM public."ExternalSignalTradeCycleAccount" x WHERE x."entryOrderIntentId" IS NOT NULL
        UNION ALL SELECT 'cycle:' || x."id", 'p:' || x."trackedPositionId"
        FROM public."ExternalSignalTradeCycleAccount" x WHERE x."trackedPositionId" IS NOT NULL
        UNION ALL SELECT 'cycle:' || x."id", 'assignment:' || x."tradingAccountSubscriptionId"
        FROM public."ExternalSignalTradeCycleAccount" x WHERE x."tradingAccountSubscriptionId" IS NOT NULL
        UNION ALL SELECT 'eo:' || x."id", 'i:' || x."orderIntentId"
        FROM public."ExternalSignalEntryExecutionObligation" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'eo:' || x."id", 'cycle:' || x."accountCycleId"
        FROM public."ExternalSignalEntryExecutionObligation" x WHERE x."accountCycleId" IS NOT NULL
        UNION ALL SELECT 'wc:' || x."id", 'i:' || x."orderIntentId"
        FROM public."ExternalSignalBrokerWorkerClaim" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'wc:' || x."id", 'eo:' || x."executionObligationId"
        FROM public."ExternalSignalBrokerWorkerClaim" x WHERE x."executionObligationId" IS NOT NULL
        UNION ALL SELECT 'wc:' || x."id", 'cycle:' || x."accountCycleId"
        FROM public."ExternalSignalBrokerWorkerClaim" x WHERE x."accountCycleId" IS NOT NULL
        UNION ALL SELECT 'f:' || x."orderIntentId", 'i:' || x."orderIntentId"
        FROM public."ExternalSignalDispatchFence" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'mo:' || x."id", 'i:' || x."orderIntentId"
        FROM public."OrderIntentMarketPolicyEnforcementObligation" x WHERE x."orderIntentId" IS NOT NULL
        UNION ALL SELECT 'mo:' || x."id", 'assignment:' || x."accountSubscriptionId"
        FROM public."OrderIntentMarketPolicyEnforcementObligation" x WHERE x."accountSubscriptionId" IS NOT NULL
        UNION ALL SELECT 'i:' || x.id, 'cycle:' || x."externalSignalAccountCycleId"
        FROM public."OrderIntent" x WHERE x."externalSignalAccountCycleId" IS NOT NULL
        UNION ALL SELECT 't:' || x.id, 'wc:' || x."workerClaimId"
        FROM public."ExternalSignalBrokerDispatchConsumption" x WHERE x."workerClaimId" IS NOT NULL
        UNION ALL SELECT 't:' || x.id, 'eo:' || x."executionObligationId"
        FROM public."ExternalSignalBrokerDispatchConsumption" x WHERE x."executionObligationId" IS NOT NULL
        UNION ALL SELECT 's:' || x.id, 'wc:' || x."workerClaimId"
        FROM public."ExternalSignalBrokerSendPermission" x WHERE x."workerClaimId" IS NOT NULL
        UNION ALL SELECT 's:' || x.id, 'eo:' || x."executionObligationId"
        FROM public."ExternalSignalBrokerSendPermission" x WHERE x."executionObligationId" IS NOT NULL
        UNION ALL SELECT 'd:' || x.id, 'mo:' || x."obligationId"
        FROM public."MarketPolicyBrokerDispatchDecision" x WHERE x."obligationId" IS NOT NULL
    ), edges(origin, destination) AS (
        SELECT origin, destination FROM stored_links
        UNION
        SELECT destination, origin FROM stored_links
    ), reachable(node, account) AS (
        -- Propagate account identities and one dangling-reference marker.
        -- Do not enumerate every origin/destination pair in a component.
        SELECT node, account FROM nodes WHERE account IS NOT NULL
        UNION
        SELECT link.origin, NULL::integer
        FROM stored_links link
        WHERE NOT EXISTS (SELECT FROM nodes n WHERE n.node = link.destination)
        UNION
        SELECT e.destination, r.account FROM reachable r JOIN edges e ON e.origin = r.node
    ), associations AS MATERIALIZED (
        SELECT n.node, count(DISTINCT r.account) AS accounts, min(r.account) AS account,
            bool_or(r.account = account_id) AS in_scope,
            bool_or(r.node IS NOT NULL AND r.account IS NULL) AS dangling
        FROM nodes n LEFT JOIN reachable r ON r.node = n.node
        GROUP BY n.node
    ), scoped AS MATERIALIZED (
        SELECT node FROM associations WHERE accounts = 1 AND account = account_id AND NOT dangling
    ), replacement_refs AS MATERIALIZED (
        -- Inspect outbound references and references into the scoped orders.
        -- Resolve ownership through stored account/intent/position evidence first.
        SELECT o.id, o.broker, ref.is_prior, ref.provider_id,
            jsonb_typeof(ref.value) = 'string' AND ref.provider_id ~ '[^[:space:]]' AS valid_key
        FROM public."BrokerOrder" o
        CROSS JOIN LATERAL (
            VALUES (true, o."rawBrokerJson"->'replaces'), (false, o."rawBrokerJson"->'replaced_by')
        ) field(is_prior, value)
        CROSS JOIN LATERAL (SELECT field.is_prior, field.value, field.value #>> '{}' AS provider_id) ref
        WHERE ref.value <> 'null'::jsonb
          AND (EXISTS (SELECT FROM scoped WHERE node = 'o:' || o.id)
            OR EXISTS (
                SELECT FROM public."BrokerOrder" target
                JOIN scoped ON scoped.node = 'o:' || target.id
                WHERE target.broker = o.broker AND target."brokerOrderId" = ref.provider_id
            ))
    ), replacement_matches AS MATERIALIZED (
        SELECT ref.id, ref.is_prior, count(target.id) AS matches, min(target.id) AS target_id,
            bool_and(scoped.node IS NOT NULL) AS target_scoped
        FROM replacement_refs ref
        LEFT JOIN public."BrokerOrder" target
          ON ref.valid_key AND target.broker = ref.broker AND target."brokerOrderId" = ref.provider_id
        LEFT JOIN scoped ON scoped.node = 'o:' || target.id
        GROUP BY ref.id, ref.is_prior
    ), replacement_edges(prior_id, next_id) AS (
        -- Reciprocal declarations describe the same directed edge.
        SELECT target_id, id FROM replacement_matches WHERE is_prior AND matches = 1 AND target_scoped
        UNION
        SELECT id, target_id FROM replacement_matches WHERE NOT is_prior AND matches = 1 AND target_scoped
    ), replacement_paths(prior_id, next_id) AS (
        SELECT prior_id, next_id FROM replacement_edges
        UNION
        SELECT path.prior_id, edge.next_id
        FROM replacement_paths path JOIN replacement_edges edge ON edge.prior_id = path.next_id
    ), activity_orders AS MATERIALIZED (
        SELECT a.id, count(o.id) AS matches, min(o."securityId") AS "securityId",
            bool_and((a."orderIntentId" IS NULL OR a."orderIntentId" = o."orderIntentId")
              AND (a."trackedPositionId" IS NULL OR o."trackedPositionId" IS NULL
                  OR a."trackedPositionId" = o."trackedPositionId")
              AND (a."orderId" IS NULL OR a."orderId" = o."brokerOrderId")) AS compatible
        FROM public."BrokerActivity" a
        JOIN scoped ON scoped.node = 'a:' || a.id
        LEFT JOIN public."BrokerOrder" o ON o.broker = a.broker
            AND (o.id = a."brokerOrderRecordId" OR (
                a."brokerOrderRecordId" IS NULL AND a.mode = 'paper' AND a."orderId" = o."brokerOrderId"))
            AND EXISTS (SELECT FROM scoped order_scope WHERE order_scope.node = 'o:' || o.id)
        GROUP BY a.id
    ), bytes AS (
        SELECT 'p' AS kind, x.id, public.b2_position_projection(x."tradingAccountId", x.id) AS encoded
        FROM public."TrackedPosition" x JOIN scoped ON scoped.node = 'p:' || x.id
        UNION ALL
        SELECT 'i' AS kind, x.id, public.b2_order_intent_row_projection(x.id) AS encoded
        FROM public."OrderIntent" x JOIN scoped ON scoped.node = 'i:' || x.id
        UNION ALL
        SELECT 'o' AS kind, x.id, public.b2_broker_order_row_projection(x.id) AS encoded
        FROM public."BrokerOrder" x JOIN scoped ON scoped.node = 'o:' || x.id
        UNION ALL
        SELECT 'a' AS kind, x.id, public.b2_broker_activity_row_projection(x.id) ||
            public.b2_frame(int4send(link."securityId")) AS encoded
        FROM public."BrokerActivity" x JOIN activity_orders link ON link.id = x.id
        UNION ALL
        SELECT 'c' AS kind, x.id, public.b2_claim_row_projection(x.id) AS encoded
        FROM public."EntryExposureClaim" x JOIN scoped ON scoped.node = 'c:' || x.id
        UNION ALL
        SELECT 's', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."tradingViewDispatchConsumptionId")) ||
            public.b2_frame(int4send(x."marketPolicyDispatchConsumptionId")) ||
            public.b2_frame(int4send(x."marketPolicyDispatchDecisionId")) ||
            public.b2_frame(int4send(x."executionObligationId")) ||
            public.b2_frame(int4send(x."workerClaimId")) ||
            public.b2_frame(int4send(x."entryExposureClaimId")) ||
            public.b2_frame(int4send(x."tradingAccountId")) ||
            public.b2_frame(int4send(x."securityId")) ||
            public.b2_frame(int4send(x."executionAuthorizationId")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(int8send(x."prePermissionFenceVersion")) ||
            public.b2_frame(public.b2_utc_microseconds(x."permittedAt" AT TIME ZONE 'UTC')) ||
            public.b2_frame(public.b2_utc_microseconds(x."effectiveDeadlineAt" AT TIME ZONE 'UTC'))
        FROM public."ExternalSignalBrokerSendPermission" x JOIN scoped ON scoped.node = 's:' || x.id
        UNION ALL
        SELECT 'r', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."permissionId")) ||
            public.b2_frame(int4send(x."tradingViewDispatchConsumptionId")) ||
            public.b2_frame(int4send(x."marketPolicyDispatchConsumptionId")) ||
            public.b2_frame(convert_to(x."outcome"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."resolvedAt" AT TIME ZONE 'UTC')) ||
            public.b2_frame(int8send(x."preResolutionFenceVersion"))
        FROM public."ExternalSignalBrokerSendResolution" x JOIN scoped ON scoped.node = 'r:' || x.id
        UNION ALL
        SELECT 't', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."executionObligationId")) ||
            public.b2_frame(int4send(x."workerClaimId")) ||
            public.b2_frame(int4send(x."marketPolicyDispatchConsumptionId")) ||
            public.b2_frame(int4send(x."rolloutGenerationId")) ||
            public.b2_frame(int4send(x."executionAuthorizationId")) ||
            public.b2_frame(int4send(x."dispatchStateVersion")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(int4send(x."brokerPostOpportunityId")) ||
            public.b2_frame(int8send(x."fenceVersion")) ||
            public.b2_frame(public.b2_utc_microseconds(x."authorizedAt" AT TIME ZONE 'UTC')) ||
            public.b2_frame(public.b2_utc_microseconds(x."authorizationDeadlineAt" AT TIME ZONE 'UTC')) ||
            public.b2_frame(public.b2_utc_microseconds(x."consumedAt" AT TIME ZONE 'UTC'))
        FROM public."ExternalSignalBrokerDispatchConsumption" x JOIN scoped ON scoped.node = 't:' || x.id
        UNION ALL
        SELECT 'm', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."decisionId")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(int4send(x."brokerPostOpportunityId")) ||
            public.b2_frame(public.b2_utc_microseconds(x."consumedAt" AT TIME ZONE 'UTC'))
        FROM public."MarketPolicyBrokerDispatchConsumption" x JOIN scoped ON scoped.node = 'm:' || x.id
        UNION ALL
        SELECT 'b', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."tradingAccountId")) ||
            public.b2_frame(int4send(x."accountSubscriptionId")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(int4send(x."opportunitySequence")) ||
            public.b2_frame(public.b2_utc_microseconds(x."opportunityAt" AT TIME ZONE 'UTC'))
        FROM public."OrderIntentBrokerPostOpportunity" x JOIN scoped ON scoped.node = 'b:' || x.id
        UNION ALL
        SELECT 'd', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."obligationId")) ||
            public.b2_frame(int4send(x."tradingAccountId")) ||
            public.b2_frame(int4send(x."accountSubscriptionId")) ||
            public.b2_frame(int4send(x."securityId")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(convert_to(x."outcome"::text, 'UTF8')) ||
            public.b2_frame(convert_to(x."reasonCode"::text, 'UTF8')) ||
            public.b2_frame(convert_to(x."dispatchDisposition"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."dispatchExpiresAt" AT TIME ZONE 'UTC'))
        FROM public."MarketPolicyBrokerDispatchDecision" x JOIN scoped ON scoped.node = 'd:' || x.id
        UNION ALL
        SELECT 'u', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."tradingAccountId")) ||
            public.b2_frame(int4send(x."accountSubscriptionId")) ||
            public.b2_frame(int4send(x."securityId")) ||
            public.b2_frame(int4send(x."brokerPostOpportunityId")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(convert_to(x."basis"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."authorizedAt" AT TIME ZONE 'UTC'))
        FROM public."MarketPolicyBrokerUnenforcedDispatch" x JOIN scoped ON scoped.node = 'u:' || x.id
        UNION ALL
        SELECT 'ce', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."claimId")) ||
            public.b2_frame(convert_to(x."eventType"::text, 'UTF8')) ||
            public.b2_frame(convert_to(x."externalSignalBrokerProtocol"::text, 'UTF8')) ||
            public.b2_frame(int4send(x."externalSignalBrokerSendResolutionId")) ||
            public.b2_frame(int4send(x."externalSignalBrokerSendPermissionId")) ||
            public.b2_frame(int4send(x."externalSignalOrderIntentId")) ||
            public.b2_frame(int4send(x."externalSignalTradingAccountId")) ||
            public.b2_frame(convert_to(x."externalSignalClientOrderId"::text, 'UTF8')) ||
            public.b2_frame(int8send(x."preAdapterFenceVersion")) ||
            public.b2_frame(public.b2_utc_microseconds(x."createdAt"))
        FROM public."EntryExposureClaimEvent" x JOIN scoped ON scoped.node = 'ce:' || x.id
        UNION ALL
        SELECT 'be', x.id, public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."opportunityId")) ||
            public.b2_frame(int4send(x."sequence")) ||
            public.b2_frame(convert_to(x."eventType"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."occurredAt" AT TIME ZONE 'UTC'))
        FROM public."OrderIntentBrokerOpportunityEvent" x JOIN scoped ON scoped.node = 'be:' || x.id
        UNION ALL
        SELECT 'cycle', x."id", public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."externalSignalTradeCycleId")) ||
            public.b2_frame(int4send(x."entrySignalRouteId")) ||
            public.b2_frame(int4send(x."tradingAccountId")) ||
            public.b2_frame(int4send(x."tradingAccountSubscriptionId")) ||
            public.b2_frame(int4send(x."subscriptionId")) ||
            public.b2_frame(int4send(x."securityId")) ||
            public.b2_frame(int4send(x."entryRolloutGenerationId")) ||
            public.b2_frame(convert_to(x."status"::text, 'UTF8')) ||
            public.b2_frame(int4send(x."entryOrderIntentId")) ||
            public.b2_frame(int4send(x."trackedPositionId")) ||
            public.b2_frame(public.b2_utc_microseconds(x."pendingExitAcceptedAt" AT TIME ZONE 'UTC')) ||
            public.b2_frame(public.b2_utc_microseconds(x."terminalAt" AT TIME ZONE 'UTC')) ||
            public.b2_frame(convert_to(x."terminalReasonCode"::text, 'UTF8')) ||
            public.b2_frame(convert_to(x."noExposureProof"::text, 'UTF8'))
        FROM public."ExternalSignalTradeCycleAccount" x JOIN scoped ON scoped.node = 'cycle:' || x."id"
        UNION ALL
        SELECT 'eo', x."id", public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."accountCycleId")) ||
            public.b2_frame(int4send(x."sourceCycleId")) ||
            public.b2_frame(int4send(x."entrySignalId")) ||
            public.b2_frame(int4send(x."entrySignalRouteId")) ||
            public.b2_frame(int4send(x."authorizationId")) ||
            public.b2_frame(int4send(x."rolloutGenerationId")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."executionEpochAt" AT TIME ZONE 'UTC'))
        FROM public."ExternalSignalEntryExecutionObligation" x JOIN scoped ON scoped.node = 'eo:' || x."id"
        UNION ALL
        SELECT 'wc', x."id", public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."executionObligationId")) ||
            public.b2_frame(int4send(x."accountCycleId")) ||
            public.b2_frame(int4send(x."rolloutGenerationId")) ||
            public.b2_frame(int4send(x."dispatchStateVersion")) ||
            public.b2_frame(convert_to(x."clientOrderId"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."claimedAt" AT TIME ZONE 'UTC'))
        FROM public."ExternalSignalBrokerWorkerClaim" x JOIN scoped ON scoped.node = 'wc:' || x."id"
        UNION ALL
        SELECT 'f', x."orderIntentId", public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int8send(x."version"))
        FROM public."ExternalSignalDispatchFence" x JOIN scoped ON scoped.node = 'f:' || x."orderIntentId"
        UNION ALL
        SELECT 'mo', x."id", public.b2_frame(int4send(x."id")) ||
            public.b2_frame(int4send(x."orderIntentId")) ||
            public.b2_frame(int4send(x."admissionAttemptId")) ||
            public.b2_frame(int4send(x."tradingAccountId")) ||
            public.b2_frame(int4send(x."accountSubscriptionId")) ||
            public.b2_frame(int4send(x."subscriptionId")) ||
            public.b2_frame(int4send(x."securityId")) ||
            public.b2_frame(int4send(x."authorizationId")) ||
            public.b2_frame(convert_to(x."obligationVersion"::text, 'UTF8')) ||
            public.b2_frame(public.b2_utc_microseconds(x."validUntil" AT TIME ZONE 'UTC'))
        FROM public."OrderIntentMarketPolicyEnforcementObligation" x JOIN scoped ON scoped.node = 'mo:' || x."id"
    )
    SELECT sha256(
        public.b2_frame(convert_to('B2_ACCOUNT_EPISODE_LOCAL_V1', 'UTF8')) ||
        public.b2_frame(int4send(account_id)) ||
        public.b2_frame(int4send(position_id)) ||
        public.b2_frame(int4send(security_id)) ||
        public.b2_frame(public.b2_utc_microseconds(opened_at)) ||
        public.b2_frame(convert_to('alpaca', 'UTF8')) ||
        public.b2_frame(public.b2_account_configuration(account_id, epoch_id)) ||
        public.b2_frame(public.b2_epoch_projection(account_id, epoch_id)) ||
        public.b2_frame(coalesce((
            SELECT string_agg(public.b2_frame(convert_to(kind, 'UTF8')) ||
                public.b2_frame(int4send(id)) || public.b2_frame(encoded),
                ''::bytea ORDER BY kind COLLATE "C", id)
            FROM bytes
        ), ''::bytea))
    )
    FROM public."TrackedPosition" episode
    JOIN public."PaperAssuranceEligibilityEpoch" epoch
      ON epoch.id = epoch_id AND epoch."accountId" = account_id AND epoch."securityId" = security_id
    WHERE (episode.id, episode."tradingAccountId", episode."securityId", episode."openedAt", episode.broker) =
          (position_id, account_id, security_id, opened_at, 'alpaca')
      AND NOT EXISTS (
          SELECT FROM associations a
          WHERE a.accounts = 0 OR (a.in_scope AND (a.accounts <> 1 OR a.dangling))
      )
      AND NOT EXISTS (
          SELECT FROM replacement_matches ref
          LEFT JOIN scoped ON scoped.node = 'o:' || ref.id
          WHERE scoped.node IS NULL OR ref.matches <> 1 OR ref.target_scoped IS NOT TRUE
      )
      AND NOT EXISTS (SELECT FROM replacement_paths WHERE prior_id = next_id)
      AND NOT EXISTS (SELECT FROM replacement_edges GROUP BY prior_id HAVING count(*) > 1)
      AND NOT EXISTS (SELECT FROM replacement_edges GROUP BY next_id HAVING count(*) > 1)
      AND NOT EXISTS (
          SELECT FROM public."TradingAccountSubscription" assignment
          LEFT JOIN public."Subscription" subscription ON subscription.id = assignment."subscriptionId"
          LEFT JOIN public."Security" security ON security.id = subscription."securityId"
          WHERE assignment."tradingAccountId" = account_id AND (
              subscription.id IS NULL OR security.id IS NULL
              OR assignment."routingStrategyId" IS DISTINCT FROM subscription."strategyId"
              OR assignment."routingSecurityId" IS DISTINCT FROM subscription."securityId"
          )
      )
      AND NOT EXISTS (
          SELECT FROM public."BrokerOrder" o JOIN scoped ON scoped.node = 'o:' || o.id
          JOIN public."OrderIntent" i ON i.id = o."orderIntentId"
          LEFT JOIN public."TrackedPosition" p ON p.id = o."trackedPositionId"
          WHERE (p.id IS NOT NULL AND (p."securityId" <> o."securityId" OR p.broker <> o.broker))
             OR (i."trackedPositionId" IS NOT NULL AND o."trackedPositionId" IS NOT NULL
                 AND i."trackedPositionId" <> o."trackedPositionId")
      )
      AND NOT EXISTS (
          SELECT FROM public."EntryExposureClaim" c JOIN scoped ON scoped.node = 'c:' || c.id
          JOIN public."OrderIntent" i ON i.id = c."orderIntentId"
          LEFT JOIN public."TrackedPosition" p ON p.id = c."trackedPositionId"
          WHERE (p.id IS NOT NULL AND p."securityId" <> c."securityId")
             OR (i."trackedPositionId" IS NOT NULL AND c."trackedPositionId" IS NOT NULL
                 AND i."trackedPositionId" <> c."trackedPositionId")
      )
      AND NOT EXISTS (
          SELECT FROM public."BrokerActivity" a JOIN scoped ON scoped.node = 'a:' || a.id
          JOIN activity_orders link ON link.id = a.id
          LEFT JOIN public."BrokerOrder" o ON o.id = a."brokerOrderRecordId"
          LEFT JOIN public."TrackedPosition" p ON p.id = a."trackedPositionId"
          WHERE link.matches > 1 OR (link.matches = 1 AND link.compatible IS NOT TRUE)
             OR (p.id IS NOT NULL AND link.matches = 1 AND p."securityId" <> link."securityId")
             OR (upper(a."activityType") = 'FILL' AND a."orderId" IS NOT NULL AND link.matches <> 1)
             OR (a."brokerOrderRecordId" IS NOT NULL AND (
                  a.broker IS DISTINCT FROM o.broker
                  OR (a."orderId" IS NOT NULL AND a."orderId" IS DISTINCT FROM o."brokerOrderId")
                  OR (a."orderIntentId" IS NOT NULL AND a."orderIntentId" IS DISTINCT FROM o."orderIntentId")
                  OR (a."trackedPositionId" IS NOT NULL AND o."trackedPositionId" IS NOT NULL
                      AND a."trackedPositionId" <> o."trackedPositionId")
                  OR (p.id IS NOT NULL AND p."securityId" IS DISTINCT FROM o."securityId")))
             OR (upper(a."activityType") = 'FILL' AND o.id IS NULL AND p.id IS NULL
                 AND a."orderIntentId" IS NULL AND NOT EXISTS (
                     SELECT FROM stored_links l WHERE l.origin = 'a:' || a.id AND l.destination LIKE 'o:%'))
      )
$digest$;

DO $revoke$
DECLARE
    grantee_name text;
BEGIN
    FOR grantee_name IN
        SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.b2_local_digest(integer,integer,integer,timestamp,uuid)'::regprocedure
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE 'REVOKE ALL ON FUNCTION public.b2_local_digest(integer,integer,integer,timestamp,uuid) FROM '
            || grantee_name || ' CASCADE';
    END LOOP;
END;
$revoke$;

CREATE FUNCTION public.b2_proof_failure(proof public."PaperAssuranceAttempt", cutoff timestamptz)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $proof$
DECLARE
    epoch public."PaperAssuranceEligibilityEpoch"%ROWTYPE;
    max_age integer;
BEGIN
    SELECT e.* INTO epoch
    FROM public."PaperAssuranceEligibilityEpoch" e
    JOIN public."PaperAssuranceActiveEpoch" slot ON
        (slot."epochId", slot."accountId", slot."brokerAccountNumber", slot."brokerAccountUuid") =
        (e.id, e."accountId", e."brokerAccountNumber", e."brokerAccountUuid")
    JOIN public."TradingAccountSubscription" assignment
      ON (assignment.id, assignment."tradingAccountId", assignment."subscriptionId",
          assignment."routingStrategyId", assignment."routingSecurityId") =
         (e."assignmentId", e."accountId", e."subscriptionId", e."strategyId", e."securityId")
    JOIN public."Subscription" subscription
      ON (subscription.id, subscription."strategyId", subscription."securityId") =
         (e."subscriptionId", e."strategyId", e."securityId")
    WHERE (e.id, e.version, e."accountId", e."securityId", e."assumptionVersion", e."assumptionDigest") =
          (proof."epochId", proof."epochVersion", proof."accountId", proof."securityId",
           proof."assumptionVersion", proof."assumptionDigest");
    IF NOT FOUND OR public.b2_closure_identity_matches(proof."epochId") IS NOT TRUE
        OR (proof."historicallyAdmissible" AND NOT epoch."publicationEligible")
    THEN RETURN 'EPOCH_INVALID'; END IF;

    SELECT p."maxObservationAgeMs" INTO max_age FROM public."PaperAssurancePolicyVersion" p
    WHERE (p.version, p.digest, p."assumptionVersion", p."assumptionDigest") =
          (proof."policyVersion", proof."policyDigest", proof."assumptionVersion", proof."assumptionDigest")
      AND p.version = (SELECT max(version) FROM public."PaperAssurancePolicyVersion")
      AND p."assumptionVersion" = (SELECT max(version) FROM public."PaperAssuranceAssumptionSet");
    IF NOT FOUND THEN RETURN 'POLICY_OR_ASSUMPTION_CHANGED'; END IF;

    IF EXISTS (
        SELECT FROM public."PaperAssuranceScopeEvent" s
        WHERE s."accountId" = proof."accountId" AND (
            (s."positionId", s."securityId", s."openedAt") = (proof."positionId", proof."securityId", proof."openedAt")
            OR (s."positionId" IS NULL AND (
                s."epochId" IS NULL OR s."epochId" = proof."epochId" OR
                (s.kind = 'HOLD' AND EXISTS (
                    SELECT FROM public."PaperAssuranceEligibilityEpoch" held_epoch
                    WHERE held_epoch.id = s."epochId" AND held_epoch."accountId" = proof."accountId"
                      AND held_epoch."securityId" = proof."securityId"
                ))
            ))
        )
    ) THEN RETURN 'SCOPE_BLOCKED'; END IF;

    IF EXISTS (
        SELECT FROM public."BrokerOrder" o WHERE o.id = proof."brokerOrderId"
          AND public.b2_provider_identifier(o."rawBrokerJson"->'asset_id') IS NOT NULL
          AND public.b2_provider_identifier(o."rawBrokerJson"->'asset_id') <> convert_to(epoch."providerAssetId", 'UTF8')
    ) THEN RETURN 'BROKER_ASSET_MISMATCH'; END IF;
    IF cutoff >= proof."expiresAt" THEN RETURN 'EXPIRED'; END IF;
    IF proof."rawGeneration" IS DISTINCT FROM (
        SELECT coalesce(max(g.version), 0) FROM public."BrokerEvidenceGeneration" g WHERE g."accountId" = proof."accountId"
    ) THEN RETURN 'RAW_GENERATION_CHANGED'; END IF;
    IF proof."b1ContractVersion" <> 4 OR public.b2_b1_episode_eligible(
        proof."accountId", proof."positionId", proof."securityId", proof."openedAt",
        epoch."brokerAccountNumber", epoch.namespace, proof."b1ObservationVersion", proof."b1AttemptId",
        proof."rawGeneration", cutoff, max_age
    ) IS NOT TRUE THEN RETURN 'B1_EVIDENCE_INVALID'; END IF;
    IF proof."localDigest" IS NULL OR proof."localDigest" IS DISTINCT FROM public.b2_local_digest(
        proof."accountId", proof."positionId", proof."securityId", proof."openedAt", proof."epochId"
    ) THEN RETURN 'LOCAL_DIGEST_CHANGED_OR_AMBIGUOUS'; END IF;
    RETURN NULL;
END;
$proof$;

DO $revoke$
DECLARE
    grantee_name text;
BEGIN
    FOR grantee_name IN
        SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.b2_proof_failure(public."PaperAssuranceAttempt",timestamptz)'::regprocedure
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE 'REVOKE ALL ON FUNCTION public.b2_proof_failure(public."PaperAssuranceAttempt",timestamptz) FROM '
            || grantee_name || ' CASCADE';
    END LOOP;
END;
$revoke$;

-- Synthetic closure history and effective-state inspection

CREATE FUNCTION public.b2_fixture_closure_authorized()
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $denial$SELECT false$denial$;

CREATE TABLE public."PaperAssuranceFixtureClosureEvidence" (
    id uuid PRIMARY KEY,
    "assertionId" text NOT NULL UNIQUE CHECK ("assertionId" ~ '[^[:space:]]'),
    "accountId" integer NOT NULL,
    "positionId" integer NOT NULL,
    "securityId" integer NOT NULL,
    "openedAt" timestamp(3) NOT NULL,
    broker text NOT NULL DEFAULT 'alpaca' CHECK (broker = 'alpaca'),
    "epochId" uuid NOT NULL,
    "brokerAccountNumber" text NOT NULL,
    "brokerAccountUuid" uuid NOT NULL,
    namespace text NOT NULL,
    environment public."TradingAccountEnvironment" NOT NULL,
    kind text NOT NULL CHECK (kind = 'SYNTHETIC_FIXTURE_V1'),
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    "authorizedAtRecording" boolean NOT NULL,
    CONSTRAINT "PaperAssuranceFixtureClosureEvidence_identity_key"
        UNIQUE (id, kind, "accountId", "positionId", "securityId", "openedAt", broker,
                "epochId", "brokerAccountNumber", "brokerAccountUuid", namespace, environment),
    CONSTRAINT "PaperAssuranceFixtureClosureEvidence_episode_fkey"
        FOREIGN KEY ("positionId", "accountId", "securityId", "openedAt", broker)
        REFERENCES public."TrackedPosition" (id, "tradingAccountId", "securityId", "openedAt", broker)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT "PaperAssuranceFixtureClosureEvidence_epoch_fkey"
        FOREIGN KEY ("epochId", "accountId", "securityId", "brokerAccountNumber", "brokerAccountUuid", namespace, environment)
        REFERENCES public."PaperAssuranceEligibilityEpoch"
            (id, "accountId", "securityId", "brokerAccountNumber", "brokerAccountUuid", namespace, environment)
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE public."PaperAssuranceFixtureClosureTerminal" (
    "evidenceId" uuid NOT NULL UNIQUE,
    "accountId" integer NOT NULL,
    "positionId" integer NOT NULL,
    "securityId" integer NOT NULL,
    "openedAt" timestamp(3) NOT NULL,
    broker text NOT NULL DEFAULT 'alpaca' CHECK (broker = 'alpaca'),
    "epochId" uuid NOT NULL,
    "brokerAccountNumber" text NOT NULL,
    "brokerAccountUuid" uuid NOT NULL,
    namespace text NOT NULL,
    environment public."TradingAccountEnvironment" NOT NULL,
    kind text NOT NULL CHECK (kind = 'SYNTHETIC_FIXTURE_V1'),
    "eventKind" text NOT NULL DEFAULT 'CLOSURE' CHECK ("eventKind" = 'CLOSURE'),
    "expectedEpisodeEventVersion" integer NOT NULL,
    "episodeEventVersion" integer NOT NULL,
    "recordedAt" timestamptz(6) NOT NULL DEFAULT now(),
    "authorizedAtRecording" boolean NOT NULL,
    PRIMARY KEY ("accountId", "positionId", "securityId", "openedAt"),
    CONSTRAINT "PaperAssuranceFixtureClosureTerminal_evidence_fkey"
        FOREIGN KEY ("evidenceId", kind, "accountId", "positionId", "securityId", "openedAt", broker,
                     "epochId", "brokerAccountNumber", "brokerAccountUuid", namespace, environment)
        REFERENCES public."PaperAssuranceFixtureClosureEvidence"
                    (id, kind, "accountId", "positionId", "securityId", "openedAt", broker,
                     "epochId", "brokerAccountNumber", "brokerAccountUuid", namespace, environment)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT "PaperAssuranceFixtureClosureTerminal_event_fkey"
        FOREIGN KEY ("accountId", "positionId", "securityId", "openedAt", "episodeEventVersion", "eventKind")
        REFERENCES public."PaperAssuranceEpisodeEvent" ("accountId", "positionId", "securityId", "openedAt", version, kind)
        ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION public.b2_closure_identity_matches(epoch_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $matches$
    SELECT EXISTS (
        SELECT FROM public."PaperAssuranceEligibilityEpoch" e
        JOIN public."PaperAssuranceFixtureIdentity" i
          ON (i."accountId", i."brokerAccountNumber", i."brokerAccountUuid", i."credentialId", i."credentialFingerprint") =
             (e."accountId", e."brokerAccountNumber", e."brokerAccountUuid", e."credentialId", e."credentialFingerprint")
        JOIN public."TradingAccount" a ON a.id = e."accountId"
        JOIN public."TradingAccountCredential" c ON c.id = i."credentialId" AND c."tradingAccountId" = a.id
        WHERE e.id = epoch_id AND e.namespace = 'ALPACA_TRADING' AND e.environment = 'PAPER'
          AND a.broker = 'ALPACA' AND a.environment = e.environment AND a."brokerAccountId" = e."brokerAccountNumber"
          AND c."keyFingerprint" = i."credentialFingerprint" AND c.status = 'ACTIVE'
          AND c."verifiedAt" IS NOT NULL AND c."revokedAt" IS NULL
          AND NOT EXISTS (
              SELECT FROM public."TradingAccount" duplicate
              WHERE duplicate.id <> a.id AND duplicate.broker = a.broker AND duplicate.environment = a.environment
                AND duplicate."brokerAccountId" = a."brokerAccountId"
          )
    )
$matches$;

CREATE FUNCTION public.b2_guard_fixture_closure()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $closure$
DECLARE
    terminal boolean := TG_RELID = 'public."PaperAssuranceFixtureClosureTerminal"'::regclass;
    identity_key bigint;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'B2 closure history is immutable' USING ERRCODE = '55000';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'B2 fixture closure requires READ COMMITTED' USING ERRCODE = '25000';
    END IF;
    NEW.kind := 'SYNTHETIC_FIXTURE_V1';
    NEW."authorizedAtRecording" := public.b2_fixture_closure_authorized();
    IF terminal AND NEW."authorizedAtRecording" IS NOT TRUE THEN
        RAISE EXCEPTION 'B2 fixture closure is unauthorized' USING ERRCODE = '23514';
    END IF;

    LOCK TABLE
        public."BrokerActivity", public."BrokerOrder", public."EntryExposureClaim",
        public."EntryExposureClaimEvent", public."ExternalSignalBrokerDispatchConsumption",
        public."ExternalSignalBrokerSendPermission", public."ExternalSignalBrokerSendResolution",
        public."MarketPolicyBrokerDispatchConsumption", public."MarketPolicyBrokerDispatchDecision",
        public."OrderIntent", public."OrderIntentBrokerPostOpportunity", public."PositionExitState",
        public."Security", public."Subscription", public."TrackedPosition",
        public."TradingAccount", public."TradingAccountCredential", public."TradingAccountSubscription"
        IN SHARE ROW EXCLUSIVE MODE NOWAIT;
    IF NOT pg_try_advisory_xact_lock(4212, 2) THEN
        RAISE EXCEPTION 'B2 fixture identity lock unavailable' USING ERRCODE = '55P03';
    END IF;
    PERFORM FROM public."TradingAccount" a WHERE a.id = NEW."accountId" FOR NO KEY UPDATE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 closure account missing' USING ERRCODE = '23503';
    END IF;
    FOR identity_key IN
        SELECT DISTINCT key FROM unnest(ARRAY[
            hashtextextended('b2:alpaca:paper:number:' || NEW."brokerAccountNumber", 0),
            hashtextextended('b2:alpaca:paper:uuid:' || NEW."brokerAccountUuid"::text, 0)
        ]) keys(key) ORDER BY key
    LOOP
        IF NOT pg_try_advisory_xact_lock(identity_key) THEN
            RAISE EXCEPTION 'B2 canonical broker identity lock unavailable' USING ERRCODE = '55P03';
        END IF;
    END LOOP;
    PERFORM FROM public."TrackedPosition" p
    WHERE (p.id, p."tradingAccountId", p."securityId", p."openedAt", p.broker) =
          (NEW."positionId", NEW."accountId", NEW."securityId", NEW."openedAt", NEW.broker)
    FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 closure episode mismatch' USING ERRCODE = '23503';
    END IF;

    LOCK TABLE public."PaperAssuranceEligibilityEpoch" IN ROW SHARE MODE NOWAIT;
    PERFORM FROM public."PaperAssuranceEligibilityEpoch" e
    WHERE (e.id, e."accountId", e."securityId", e."brokerAccountNumber", e."brokerAccountUuid", e.namespace, e.environment) =
          (NEW."epochId", NEW."accountId", NEW."securityId", NEW."brokerAccountNumber", NEW."brokerAccountUuid",
           NEW.namespace, NEW.environment)
    FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'B2 closure epoch mismatch' USING ERRCODE = '23503';
    END IF;
    IF terminal THEN
        LOCK TABLE public."PaperAssuranceActiveEpoch", public."PaperAssuranceFixtureClosureEvidence"
            IN ROW SHARE MODE NOWAIT;
        LOCK TABLE public."PaperAssuranceFixtureIdentity" IN ACCESS SHARE MODE NOWAIT;
        PERFORM FROM public."PaperAssuranceActiveEpoch" slot
        WHERE (slot."epochId", slot."accountId", slot."brokerAccountNumber", slot."brokerAccountUuid") =
              (NEW."epochId", NEW."accountId", NEW."brokerAccountNumber", NEW."brokerAccountUuid")
        FOR SHARE NOWAIT;
        IF NOT FOUND OR public.b2_closure_identity_matches(NEW."epochId") IS NOT TRUE THEN
            RAISE EXCEPTION 'B2 closure requires an active exact epoch' USING ERRCODE = '23514';
        END IF;
        PERFORM FROM public."PaperAssuranceFixtureClosureEvidence" e
        WHERE (e.id, e.kind, e."accountId", e."positionId", e."securityId", e."openedAt", e.broker,
               e."epochId", e."brokerAccountNumber", e."brokerAccountUuid", e.namespace, e.environment) =
              (NEW."evidenceId", NEW.kind, NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt", NEW.broker,
               NEW."epochId", NEW."brokerAccountNumber", NEW."brokerAccountUuid", NEW.namespace, NEW.environment)
          AND e."authorizedAtRecording"
        FOR KEY SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'B2 closure requires exact authorized evidence' USING ERRCODE = '23514';
        END IF;
        NEW."eventKind" := 'CLOSURE';
        NEW."episodeEventVersion" := public.b2_advance_episode(
            NEW."accountId", NEW."positionId", NEW."securityId", NEW."openedAt",
            NEW."expectedEpisodeEventVersion", NULL, NEW."eventKind");
    END IF;
    NEW."recordedAt" := clock_timestamp();
    RETURN NEW;
END;
$closure$;

CREATE TRIGGER "PaperAssuranceFixtureClosureEvidence_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceFixtureClosureEvidence"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_fixture_closure();
CREATE TRIGGER "PaperAssuranceFixtureClosureEvidence_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceFixtureClosureEvidence"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_fixture_closure();
CREATE TRIGGER "PaperAssuranceFixtureClosureTerminal_write_guard"
BEFORE INSERT OR UPDATE OR DELETE ON public."PaperAssuranceFixtureClosureTerminal"
FOR EACH ROW EXECUTE FUNCTION public.b2_guard_fixture_closure();
CREATE TRIGGER "PaperAssuranceFixtureClosureTerminal_truncate_guard"
BEFORE TRUNCATE ON public."PaperAssuranceFixtureClosureTerminal"
FOR EACH STATEMENT EXECUTE FUNCTION public.b2_guard_fixture_closure();

-- Owner-only projection for the fixture checkpoint. Full proof qualification
-- requires the separate local projection and proof fence.
CREATE FUNCTION public.b2_inspect_fixture_episode(
    account_id integer, position_id integer, security_id integer, opened_at timestamp
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $inspect$
    WITH cutoff AS MATERIALIZED (SELECT clock_timestamp() AS at), head AS (
        SELECT h.* FROM public."PaperAssuranceEpisodeHead" h
        WHERE (h."accountId", h."positionId", h."securityId", h."openedAt") =
              (account_id, position_id, security_id, opened_at)
    ), closure AS (
        SELECT t."evidenceId", e."assertionId", t.kind, t."recordedAt", t."episodeEventVersion"
        FROM head h
        JOIN public."PaperAssuranceFixtureClosureTerminal" t
          ON (t."accountId", t."positionId", t."securityId", t."openedAt", t.broker, t."episodeEventVersion") =
             (h."accountId", h."positionId", h."securityId", h."openedAt", h.broker, h."terminalVersion")
        JOIN public."PaperAssuranceEpisodeEvent" event
          ON (event."accountId", event."positionId", event."securityId", event."openedAt", event.version, event.kind) =
             (t."accountId", t."positionId", t."securityId", t."openedAt", t."episodeEventVersion", t."eventKind")
        JOIN public."PaperAssuranceFixtureClosureEvidence" e
          ON (e.id, e.kind, e."accountId", e."positionId", e."securityId", e."openedAt", e.broker,
              e."epochId", e."brokerAccountNumber", e."brokerAccountUuid", e.namespace, e.environment) =
             (t."evidenceId", t.kind, t."accountId", t."positionId", t."securityId", t."openedAt", t.broker,
              t."epochId", t."brokerAccountNumber", t."brokerAccountUuid", t.namespace, t.environment)
        JOIN public."PaperAssuranceEligibilityEpoch" epoch
          ON (epoch.id, epoch."accountId", epoch."securityId", epoch."brokerAccountNumber",
              epoch."brokerAccountUuid", epoch.namespace, epoch.environment) =
             (t."epochId", t."accountId", t."securityId", t."brokerAccountNumber",
              t."brokerAccountUuid", t.namespace, t.environment)
        JOIN public."TrackedPosition" p
          ON (p.id, p."tradingAccountId", p."securityId", p."openedAt", p.broker) =
             (h."positionId", h."accountId", h."securityId", h."openedAt", h.broker)
        WHERE public.b2_fixture_closure_authorized() AND e."authorizedAtRecording" AND t."authorizedAtRecording"
          AND e.kind = 'SYNTHETIC_FIXTURE_V1' AND t.kind = 'SYNTHETIC_FIXTURE_V1'
          AND event.kind = 'CLOSURE' AND h."episodeEventVersion" = h."terminalVersion"
          AND public.b2_closure_identity_matches(epoch.id)
    ), holds AS (
        SELECT jsonb_build_object('source', 'B2', 'scopeKey', s."scopeKey",
                                  'version', s.version, 'reason', s.reason) AS evidence
        FROM public."PaperAssuranceScopeEvent" s
        WHERE s."accountId" = account_id AND s.kind = 'HOLD' AND (
            (s."positionId", s."securityId", s."openedAt") = (position_id, security_id, opened_at)
            OR (s."positionId" IS NULL AND (s."epochId" IS NULL OR EXISTS (
                SELECT FROM public."PaperAssuranceEligibilityEpoch" e
                WHERE e.id = s."epochId" AND e."accountId" = account_id AND e."securityId" = security_id
            )))
        )
        UNION ALL
        SELECT jsonb_build_object('source', 'B1', 'positionId', d."positionId",
                                  'version', o.version, 'reason', o.reason)
        FROM public."PositionQuantityDiagnostic" d
        JOIN public."PositionQuantityObservation" o ON o."positionId" = d."positionId"
        WHERE d."accountId" = account_id AND d.broker = 'alpaca' AND d.environment = 'PAPER'
          AND d.namespace = 'ALPACA_TRADING' AND o.state = 'HELD'
    ), history AS (
        SELECT EXISTS (
            SELECT FROM public."PaperAssuranceAttempt" a
            WHERE (a."accountId", a."positionId", a."securityId", a."openedAt") =
                  (account_id, position_id, security_id, opened_at)
              AND a."historicallyAdmissible" AND a.outcome = 'QUALIFIED'
        ) AS admissible
    ), latest AS (
        SELECT a AS proof, a."historicallyAdmissible", a.outcome FROM public."PaperAssuranceAttempt" a
        WHERE (a."accountId", a."positionId", a."securityId", a."openedAt") =
              (account_id, position_id, security_id, opened_at)
        ORDER BY a.version DESC LIMIT 1
    ), decision AS MATERIALIZED (
        SELECT CASE
            WHEN EXISTS (SELECT FROM closure) OR EXISTS (SELECT FROM holds) OR NOT history.admissible THEN NULL
            WHEN EXISTS (SELECT FROM head WHERE "terminalVersion" IS NOT NULL) THEN 'EPISODE_TERMINAL_UNVERIFIED'
            WHEN latest."historicallyAdmissible" IS NOT TRUE OR latest.outcome <> 'QUALIFIED' THEN 'SUPERSEDED_BY_LATER_ATTEMPT'
            ELSE coalesce(public.b2_proof_failure(latest.proof, cutoff.at),
                CASE WHEN public.b2_publication_authorized() IS NOT TRUE THEN 'PUBLICATION_UNAUTHORIZED' END)
        END AS refusal
        FROM history CROSS JOIN cutoff LEFT JOIN latest ON true
    )
    SELECT jsonb_build_object(
        'state', CASE WHEN EXISTS (SELECT FROM closure) THEN 'CLOSED'
                      WHEN EXISTS (SELECT FROM holds) THEN 'HELD'
                      WHEN NOT history.admissible THEN 'UNQUALIFIED'
                      WHEN decision.refusal IS NOT NULL THEN 'STALE' ELSE 'POLICY_QUALIFIED' END,
        'reason', decision.refusal,
        'closure', (SELECT to_jsonb(closure) FROM closure),
        'holds', (SELECT coalesce(jsonb_agg(evidence ORDER BY evidence), '[]'::jsonb) FROM holds)
    ) FROM history CROSS JOIN decision
$inspect$;

DO $protect$
DECLARE
    acl_entry record;
BEGIN
    FOR acl_entry IN
        SELECT DISTINCT c.relname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
            ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        WHERE c.oid IN ('public."PaperAssuranceFixtureClosureEvidence"'::regclass,
                        'public."PaperAssuranceFixtureClosureTerminal"'::regclass)
          AND acl.grantee <> c.relowner
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s CASCADE', acl_entry.relname, acl_entry.grantee);
    END LOOP;
    FOR acl_entry IN
        SELECT DISTINCT p.oid::regprocedure AS signature, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
            ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid IN ('public.b2_fixture_closure_authorized()'::regprocedure,
                        'public.b2_closure_identity_matches(uuid)'::regprocedure,
                        'public.b2_guard_fixture_closure()'::regprocedure,
                        'public.b2_inspect_fixture_episode(integer,integer,integer,timestamp)'::regprocedure)
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s CASCADE', acl_entry.signature, acl_entry.grantee);
    END LOOP;
END;
$protect$;

-- Restate the C3A application-wide audit after the final routine definitions.
DO $c3a_global$
DECLARE
  item record;
  trusted text := format('search_path=pg_catalog, %I, pg_temp', current_schema());
  pinned integer := 0;
  unpinned integer;
BEGIN
  FOR item IN
    SELECT p.oid::regprocedure AS signature, p.prokind,
           ARRAY(SELECT c FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%') AS existing_paths
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname=current_schema() AND p.prokind IN ('f','p') AND l.lanname NOT IN ('c','internal')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
    ORDER BY p.oid
  LOOP
    IF cardinality(item.existing_paths) > 0 AND item.existing_paths IS DISTINCT FROM ARRAY[trusted] THEN
      RAISE EXCEPTION 'function % already pins %; review it before overriding with %', item.signature, item.existing_paths, trusted;
    END IF;
    EXECUTE format('ALTER %s %s SET search_path = pg_catalog, %I, pg_temp',
      CASE item.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, item.signature, current_schema());
    pinned := pinned + 1;
  END LOOP;

  SELECT count(*) INTO unpinned
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid=p.pronamespace
  JOIN pg_language l ON l.oid=p.prolang
  WHERE n.nspname=current_schema() AND p.prokind IN ('f','p') AND l.lanname NOT IN ('c','internal')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
    AND (ARRAY(SELECT c FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%')
         IS DISTINCT FROM ARRAY[trusted]);
  IF unpinned <> 0 THEN RAISE EXCEPTION '% application functions still lack the trusted search_path', unpinned; END IF;
  RAISE NOTICE 'pinned trusted search_path on % application functions', pinned;
END $c3a_global$;

COMMIT;

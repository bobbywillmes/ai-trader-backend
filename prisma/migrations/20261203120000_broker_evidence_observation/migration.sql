-- CreateEnum
CREATE TYPE "EvidenceTerminalOutcome" AS ENUM ('TRAVERSAL_EXHAUSTED', 'PAGE_CAP', 'CURSOR_STALLED', 'INTERRUPTED', 'PROVIDER_ERROR', 'MALFORMED', 'INCONSISTENT');

-- CreateEnum
CREATE TYPE "QuantityDiagnosticState" AS ENUM ('UNVERIFIED', 'HELD', 'CLOSED');

-- CreateTable
CREATE TABLE "BrokerEvidenceAttempt" (
    "id" UUID NOT NULL,
    "accountId" INTEGER NOT NULL,
    "brokerAccountId" TEXT NOT NULL,
    "namespace" TEXT NOT NULL,
    "environment" "TradingAccountEnvironment" NOT NULL,
    "predecessorId" UUID,
    "query" JSONB NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerEvidenceAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BrokerEvidencePage" (
    "attemptId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "requested" TEXT,
    "next" TEXT,
    "responseHash" TEXT NOT NULL,
    "rejected" BOOLEAN NOT NULL DEFAULT false,
    "factIds" BIGINT[],
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "metadata" JSONB,

    CONSTRAINT "BrokerEvidencePage_pkey" PRIMARY KEY ("attemptId","sequence")
);

-- CreateTable
CREATE TABLE "BrokerEvidenceTerminal" (
    "attemptId" UUID NOT NULL,
    "outcome" "EvidenceTerminalOutcome" NOT NULL,
    "endedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerEvidenceTerminal_pkey" PRIMARY KEY ("attemptId")
);

-- CreateTable
CREATE TABLE "BrokerEvidenceFact" (
    "id" BIGSERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "brokerAccountId" TEXT NOT NULL,
    "namespace" TEXT NOT NULL,
    "environment" "TradingAccountEnvironment" NOT NULL,
    "activityId" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "facts" JSONB NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerEvidenceFact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BrokerEvidenceGeneration" (
    "accountId" INTEGER NOT NULL,
    "version" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "attemptId" UUID,
    "evidence" JSONB NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerEvidenceGeneration_pkey" PRIMARY KEY ("accountId","version")
);

-- CreateTable
CREATE TABLE "PositionQuantityDiagnostic" (
    "positionId" INTEGER NOT NULL,
    "accountId" INTEGER NOT NULL,
    "securityId" INTEGER NOT NULL,
    "namespace" TEXT NOT NULL,
    "environment" "TradingAccountEnvironment" NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PositionQuantityDiagnostic_pkey" PRIMARY KEY ("positionId")
);

-- CreateTable
CREATE TABLE "PositionQuantityObservation" (
    "attemptId" UUID NOT NULL,
    "positionId" INTEGER NOT NULL,
    "version" BIGINT NOT NULL,
    "generation" BIGINT NOT NULL,
    "state" "QuantityDiagnosticState" NOT NULL,
    "reason" TEXT NOT NULL,
    "sample" JSONB NOT NULL,
    "evidence" JSONB NOT NULL,
    "attributable" DECIMAL(38,18),
    "aggregate" DECIMAL(38,18),
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PositionQuantityObservation_pkey" PRIMARY KEY ("positionId","version")
);

-- CreateIndex
CREATE UNIQUE INDEX "BrokerEvidenceFact_identity_key" ON "BrokerEvidenceFact"("accountId", "brokerAccountId", "namespace", "environment", "activityId", "digest");

CREATE FUNCTION b1_immutable() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'B1 evidence is append-only';
END;
$$;

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['BrokerEvidenceAttempt','BrokerEvidenceFact','BrokerEvidencePage',
    'BrokerEvidenceTerminal','BrokerEvidenceGeneration','PositionQuantityDiagnostic','PositionQuantityObservation']
  LOOP
    EXECUTE format('CREATE TRIGGER b1_immutable BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION b1_immutable()', name);
    EXECUTE format('CREATE TRIGGER b1_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION b1_immutable()', name);
  END LOOP;
END;
$$;

CREATE FUNCTION b1_guard_attempt() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM "TradingAccount" WHERE id = NEW."accountId"
    AND broker = 'ALPACA' AND environment = NEW.environment
    AND "brokerAccountId" = NEW."brokerAccountId" FOR SHARE;
  IF NOT FOUND OR NEW.namespace <> 'ALPACA_TRADING'
    OR NEW.query->>'endpoint' IS DISTINCT FROM '/v2/account/activities'
    OR NEW.query->>'contract' IS DISTINCT FROM '1'
    OR NOT COALESCE((NEW.query->>'after')::timestamptz < (NEW.query->>'until')::timestamptz, false)
    OR NOT COALESCE((NEW.query->>'pageSize')::int BETWEEN 1 AND 100, false)
    OR NEW.query->>'direction' IS DISTINCT FROM 'asc' THEN
    RAISE EXCEPTION 'Invalid B1 acquisition scope';
  END IF;
  IF NEW."predecessorId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "BrokerEvidenceAttempt" a JOIN "BrokerEvidenceTerminal" t ON t."attemptId" = a.id
    WHERE a.id = NEW."predecessorId" AND a."accountId" = NEW."accountId"
      AND a."brokerAccountId" = NEW."brokerAccountId" AND a.environment = NEW.environment
      AND a.namespace = NEW.namespace AND a.query = NEW.query
  ) THEN RAISE EXCEPTION 'Invalid B1 predecessor'; END IF;
  NEW."startedAt" := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_attempt BEFORE INSERT ON "BrokerEvidenceAttempt" FOR EACH ROW EXECUTE FUNCTION b1_guard_attempt();

CREATE FUNCTION b1_guard_traversal() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE a "BrokerEvidenceAttempt"; p "BrokerEvidencePage"; final_token text;
BEGIN
  SELECT * INTO STRICT a FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId" FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "BrokerEvidenceTerminal" WHERE "attemptId" = a.id) THEN
    RAISE EXCEPTION 'B1 acquisition is terminal';
  END IF;
  SELECT * INTO p FROM "BrokerEvidencePage" WHERE "attemptId" = a.id ORDER BY sequence DESC LIMIT 1;
  IF TG_TABLE_NAME = 'BrokerEvidenceTerminal' THEN
    IF NEW.outcome = 'TRAVERSAL_EXHAUSTED' AND (p.sequence IS NULL OR p.rejected OR cardinality(p."factIds") <> 0) THEN
      RAISE EXCEPTION 'B1 exhaustion requires a terminal empty page';
    END IF;
    NEW."endedAt" := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.sequence <> coalesce(p.sequence, 0) + 1
    OR NEW.requested IS DISTINCT FROM p.next
    OR (p.sequence IS NOT NULL AND (p.next IS NULL OR p.rejected))
    OR NEW."requestedAt" > NEW."receivedAt"
    OR cardinality(NEW."factIds") > (a.query->>'pageSize')::int THEN
    RAISE EXCEPTION 'Invalid B1 page lineage';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(NEW."factIds") AS f(id)
    LEFT JOIN "BrokerEvidenceFact" v ON v.id = f.id AND v."accountId" = a."accountId"
      AND v."brokerAccountId" = a."brokerAccountId" AND v.namespace = a.namespace AND v.environment = a.environment
    WHERE v.id IS NULL) THEN RAISE EXCEPTION 'B1 fact outside acquisition scope'; END IF;
  SELECT "activityId" INTO final_token FROM "BrokerEvidenceFact"
    WHERE id = NEW."factIds"[cardinality(NEW."factIds")];
  IF NEW.next IS DISTINCT FROM final_token OR (NEW.next IS NOT NULL AND NEW.next = '') OR (NOT NEW.rejected AND EXISTS (
    SELECT 1 FROM "BrokerEvidencePage" WHERE "attemptId" = a.id AND next = NEW.next
  )) THEN RAISE EXCEPTION 'B1 cursor stalled'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_page BEFORE INSERT ON "BrokerEvidencePage" FOR EACH ROW EXECUTE FUNCTION b1_guard_traversal();
CREATE TRIGGER b1_terminal BEFORE INSERT ON "BrokerEvidenceTerminal" FOR EACH ROW EXECUTE FUNCTION b1_guard_traversal();

CREATE FUNCTION b1_guard_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || NEW."accountId", 0));
  IF NOT EXISTS (SELECT 1 FROM "TradingAccount" WHERE id = NEW."accountId")
    OR (NEW."attemptId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId" AND "accountId" = NEW."accountId"
    ))
    OR NEW.version <> 1 + coalesce((SELECT max(version) FROM "BrokerEvidenceGeneration" WHERE "accountId" = NEW."accountId"), 0) THEN
    RAISE EXCEPTION 'Invalid B1 evidence generation';
  END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_generation BEFORE INSERT ON "BrokerEvidenceGeneration" FOR EACH ROW EXECUTE FUNCTION b1_guard_generation();

CREATE FUNCTION b1_fact_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || NEW."accountId", 0));
  IF NOT EXISTS (SELECT 1 FROM "TradingAccount" WHERE id = NEW."accountId" AND broker = 'ALPACA'
    AND environment = NEW.environment AND "brokerAccountId" = NEW."brokerAccountId")
    OR NEW.namespace <> 'ALPACA_TRADING' OR NEW."activityId" = '' THEN
    RAISE EXCEPTION 'Invalid B1 fact scope';
  END IF;
  INSERT INTO "BrokerEvidenceGeneration" ("accountId", version, reason, evidence)
  SELECT NEW."accountId", 1 + coalesce(max(version), 0), 'FACT_VERSION_ADDED', jsonb_build_object('factId', NEW.id::text)
  FROM "BrokerEvidenceGeneration" WHERE "accountId" = NEW."accountId";
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_fact AFTER INSERT ON "BrokerEvidenceFact" FOR EACH ROW EXECUTE FUNCTION b1_fact_generation();

CREATE FUNCTION b1_guard_diagnostic() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE d "PositionQuantityDiagnostic"; p "TrackedPosition"; prior "PositionQuantityObservation";
BEGIN
  IF TG_TABLE_NAME = 'PositionQuantityDiagnostic' THEN
    SELECT * INTO d FROM jsonb_populate_record(NULL::"PositionQuantityDiagnostic", to_jsonb(NEW));
  ELSE
    SELECT * INTO STRICT d FROM "PositionQuantityDiagnostic" WHERE "positionId" = NEW."positionId";
  END IF;
  SELECT * INTO STRICT p FROM "TrackedPosition" WHERE id = d."positionId" FOR NO KEY UPDATE;
  IF p."tradingAccountId" IS DISTINCT FROM d."accountId" OR p."securityId" <> d."securityId"
    OR p."openedAt" <> d."openedAt" OR p.broker <> 'alpaca' OR d.namespace <> 'ALPACA_TRADING'
    OR NOT EXISTS (SELECT 1 FROM "TradingAccount" WHERE id = d."accountId" AND environment = d.environment AND broker = 'ALPACA') THEN
    RAISE EXCEPTION 'Invalid B1 episode scope';
  END IF;
  IF TG_TABLE_NAME = 'PositionQuantityDiagnostic' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || d."accountId", 0));
  SELECT * INTO prior FROM "PositionQuantityObservation" WHERE "positionId" = d."positionId" ORDER BY version DESC LIMIT 1;
  IF NOT EXISTS (SELECT 1 FROM "BrokerEvidenceAttempt" a WHERE a.id = NEW."attemptId"
    AND a."accountId" = d."accountId" AND a.environment = d.environment AND a.namespace = d.namespace)
    OR NEW.version <> coalesce(prior.version, 0) + 1 OR prior.state = 'CLOSED'
    OR (prior.state = 'HELD' AND NEW.state = 'UNVERIFIED')
    OR NEW.generation <> coalesce((SELECT max(version) FROM "BrokerEvidenceGeneration" WHERE "accountId" = d."accountId"), 0)
    OR NEW.sample IS DISTINCT FROM jsonb_build_object('status', p.status, 'qty', p.qty,
      'lastSyncedAt', p."lastSyncedAt", 'closedAt', p."closedAt", 'rawPositionJson', p."rawPositionJson")
    OR (NEW.state = 'CLOSED') <> (p.status = 'closed') THEN
    RAISE EXCEPTION 'Stale or invalid B1 diagnostic';
  END IF;
  NEW."observedAt" := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_episode BEFORE INSERT ON "PositionQuantityDiagnostic" FOR EACH ROW EXECUTE FUNCTION b1_guard_diagnostic();
CREATE TRIGGER b1_observation BEFORE INSERT ON "PositionQuantityObservation" FOR EACH ROW EXECUTE FUNCTION b1_guard_diagnostic();

-- Restate trusted search paths after adding application functions.
DO $$
DECLARE item record; trusted text := format('search_path=pg_catalog, %I, pg_temp', current_schema()); unpinned integer;
BEGIN
  FOR item IN SELECT p.oid::regprocedure signature,p.prokind,(SELECT c FROM unnest(coalesce(p.proconfig,ARRAY[]::text[])) c WHERE c LIKE 'search_path=%') existing_path
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname=current_schema() AND p.prokind IN ('f','p') AND l.lanname NOT IN ('c','internal')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e') ORDER BY p.oid
  LOOP
    IF item.existing_path IS NOT NULL AND item.existing_path IS DISTINCT FROM trusted THEN RAISE EXCEPTION 'function % pins unexpected %',item.signature,item.existing_path; END IF;
    EXECUTE format('ALTER %s %s SET search_path = pg_catalog, %I, pg_temp',CASE item.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,item.signature,current_schema());
  END LOOP;
  SELECT count(*) INTO unpinned FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname=current_schema() AND p.prokind IN ('f','p') AND l.lanname NOT IN ('c','internal')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
      AND NOT (trusted=ANY(coalesce(p.proconfig,ARRAY[]::text[])));
  IF unpinned<>0 THEN RAISE EXCEPTION '% application functions still lack the trusted search_path',unpinned; END IF;
END $$;

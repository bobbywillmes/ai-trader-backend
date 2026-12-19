BEGIN;
-- CreateEnum
CREATE TYPE "TrackedPositionOwnershipState" AS ENUM ('PENDING_MARKED_ORIGIN', 'VERIFIED_MARKED_ORIGIN', 'OWNERSHIP_CONFLICT', 'TERMINAL_WITH_EVIDENCE');

-- CreateTable
CREATE TABLE "TrackedPositionOwnership" (
    "trackedPositionId" INTEGER NOT NULL,
    "tradingAccountId" INTEGER NOT NULL,
    "securityId" INTEGER NOT NULL,
    "episodeOpenedAt" TIMESTAMP(3) NOT NULL,
    "broker" TEXT NOT NULL DEFAULT 'alpaca',
    "environment" "TradingAccountEnvironment" NOT NULL DEFAULT 'PAPER',
    "brokerAccountNumber" TEXT,
    "brokerAccountUuid" UUID,
    "providerAssetId" UUID,
    "identityEvidence" JSONB NOT NULL,
    "firstObservationId" UUID NOT NULL,
    "firstObservedAt" TIMESTAMPTZ(6) NOT NULL,
    "firstObservationEvidence" JSONB NOT NULL,
    "quantityObservationVersion" BIGINT,
    "candidateClaimId" INTEGER NOT NULL,
    "candidateOrderIntentId" INTEGER NOT NULL,
    "state" "TrackedPositionOwnershipState" NOT NULL DEFAULT 'PENDING_MARKED_ORIGIN',
    "version" INTEGER NOT NULL DEFAULT 1,
    "transitionEvidence" JSONB NOT NULL,
    "recordedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackedPositionOwnership_pkey" PRIMARY KEY ("trackedPositionId")
);

-- CreateTable
CREATE TABLE "TrackedPositionOwnershipTransition" (
    "trackedPositionId" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "candidateOrderIntentId" INTEGER NOT NULL,
    "priorState" "TrackedPositionOwnershipState",
    "nextState" "TrackedPositionOwnershipState" NOT NULL,
    "evidence" JSONB NOT NULL,
    "recordedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "TrackedPositionOwnershipTransition_pkey" PRIMARY KEY ("trackedPositionId","version")
);

-- CreateIndex
CREATE UNIQUE INDEX "TrackedPositionOwnership_firstObservationId_key" ON "TrackedPositionOwnership"("firstObservationId");

-- CreateIndex
CREATE INDEX "TrackedPositionOwnership_candidateClaimId_idx" ON "TrackedPositionOwnership"("candidateClaimId");

-- CreateIndex
CREATE INDEX "TrackedPositionOwnership_candidateOrderIntentId_idx" ON "TrackedPositionOwnership"("candidateOrderIntentId");

-- CreateIndex
CREATE UNIQUE INDEX "TrackedPositionOwnership_candidate_key" ON "TrackedPositionOwnership"("trackedPositionId", "candidateOrderIntentId");

-- CreateIndex
CREATE UNIQUE INDEX "TradingAccount_ownership_environment_key" ON "TradingAccount"("id", "environment");

-- CreateIndex
CREATE UNIQUE INDEX "EntryExposureClaim_ownership_identity_key" ON "EntryExposureClaim"("id", "tradingAccountId", "securityId", "orderIntentId");

-- AddForeignKey
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_episode_fkey" FOREIGN KEY ("trackedPositionId", "tradingAccountId", "securityId", "episodeOpenedAt", "broker") REFERENCES "TrackedPosition"("id", "tradingAccountId", "securityId", "openedAt", "broker") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_account_fkey" FOREIGN KEY ("tradingAccountId", "environment") REFERENCES "TradingAccount"("id", "environment") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_claim_fkey" FOREIGN KEY ("candidateClaimId", "tradingAccountId", "securityId", "candidateOrderIntentId") REFERENCES "EntryExposureClaim"("id", "tradingAccountId", "securityId", "orderIntentId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_obligation_fkey" FOREIGN KEY ("candidateOrderIntentId") REFERENCES "ExternalSignalEntryExecutionObligation"("orderIntentId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_observation_fkey" FOREIGN KEY ("trackedPositionId", "quantityObservationVersion") REFERENCES "PositionQuantityObservation"("positionId", "version") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TrackedPositionOwnershipTransition" ADD CONSTRAINT "TrackedPositionOwnershipTransition_owner_fkey" FOREIGN KEY ("trackedPositionId", "candidateOrderIntentId") REFERENCES "TrackedPositionOwnership"("trackedPositionId", "candidateOrderIntentId") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- M2.1A.1 is a schema-only checkpoint. The migrator may construct pending
-- evidence; the application role has read access only. No verified or terminal
-- transition is authorized by this migration.
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_paper_check"
  CHECK ("environment" = 'PAPER' AND "broker" = 'alpaca');
ALTER TABLE "TrackedPositionOwnership" ADD CONSTRAINT "TrackedPositionOwnership_evidence_check"
  CHECK (jsonb_typeof("firstObservationEvidence") = 'object' AND "firstObservationEvidence" <> '{}'::jsonb
    AND jsonb_typeof("identityEvidence") = 'object'
    AND jsonb_typeof("transitionEvidence") = 'object' AND "transitionEvidence" <> '{}'::jsonb
    AND ("brokerAccountNumber" IS NULL OR (btrim("brokerAccountNumber", U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') <> ''
      AND coalesce(jsonb_typeof("identityEvidence"->'accountNumberReference') = 'string'
        AND btrim("identityEvidence"->>'accountNumberReference', U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') <> '', false)))
    AND ("brokerAccountUuid" IS NULL OR coalesce(jsonb_typeof("identityEvidence"->'accountUuidReference') = 'string'
        AND btrim("identityEvidence"->>'accountUuidReference', U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') <> '', false))
    AND ("providerAssetId" IS NULL OR coalesce(jsonb_typeof("identityEvidence"->'assetReference') = 'string'
        AND btrim("identityEvidence"->>'assetReference', U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') <> '', false))
    AND "version" > 0);

-- A candidate may have only one current pending episode. Conflict history
-- remains append-preserved when a pending reservation is relinquished.
CREATE UNIQUE INDEX "TrackedPositionOwnership_pending_candidate_key"
  ON "TrackedPositionOwnership" ("candidateOrderIntentId")
  WHERE state = 'PENDING_MARKED_ORIGIN';

-- The lifetime uniqueness anchor is history, so a future terminal transition
-- cannot erase the verified opening episode's reservation.
CREATE UNIQUE INDEX "TrackedPositionOwnershipTransition_verified_opening_key"
  ON "TrackedPositionOwnershipTransition" ("candidateOrderIntentId")
  WHERE "nextState" = 'VERIFIED_MARKED_ORIGIN';

CREATE FUNCTION public.position_ownership_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $guard$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'ownership evidence cannot be removed' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('PENDING_MARKED_ORIGIN', 'OWNERSHIP_CONFLICT') OR NEW.version <> 1 THEN
      RAISE EXCEPTION 'ownership must start pending or conflicting at version 1' USING ERRCODE = '23514';
    END IF;
    -- Read only. A future writer must pre-lock the catalog, exposure, episode
    -- and candidate graph in the reviewed order before issuing this INSERT.
    IF NOT EXISTS (
      SELECT FROM public."EntryExposureClaim" c
      JOIN public."OrderIntent" i ON i.id = c."orderIntentId"
      JOIN public."TrackedPosition" p ON p.id = NEW."trackedPositionId"
      JOIN public."ExternalSignalEntryExecutionObligation" o ON o."orderIntentId" = i.id
      JOIN public."ExternalSignalTradeCycleAccount" a ON a.id = o."accountCycleId"
      WHERE c.id = NEW."candidateClaimId" AND c."orderIntentId" = NEW."candidateOrderIntentId"
        AND c."tradingAccountId" = NEW."tradingAccountId" AND c."securityId" = NEW."securityId"
        AND i."tradingAccountId" = NEW."tradingAccountId" AND lower(i.side) = 'buy'
        AND i."externalSignalAccountCycleId" = a.id
        AND a."tradingAccountId" = NEW."tradingAccountId" AND a."securityId" = NEW."securityId"
        AND c."releasedAt" IS NULL
        AND (NEW.state = 'OWNERSHIP_CONFLICT' OR (
          (c."trackedPositionId" IS NULL OR c."trackedPositionId" = NEW."trackedPositionId")
          AND p.status IN ('open', 'closing') AND p."closedAt" IS NULL
          AND isfinite(p."openedAt") AND isfinite(i."createdAt")
          AND p."openedAt" >= i."createdAt"))
    ) THEN
      RAISE EXCEPTION 'ownership candidate must identify the held marked claim' USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'PENDING_MARKED_ORIGIN' AND EXISTS (
      SELECT FROM public."PositionExitState" e WHERE e."trackedPositionId" = NEW."trackedPositionId"
    ) THEN
      RAISE EXCEPTION 'existing exit snapshot requires a conflict overlay' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['state','version','transitionEvidence','recordedAt'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['state','version','transitionEvidence','recordedAt']) THEN
      RAISE EXCEPTION 'original ownership identity and provenance are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.state <> 'PENDING_MARKED_ORIGIN' OR NEW.state <> 'OWNERSHIP_CONFLICT'
      OR NEW.version <> OLD.version OR NEW."transitionEvidence" = OLD."transitionEvidence" THEN
      RAISE EXCEPTION 'ownership transition unavailable at this checkpoint' USING ERRCODE = '23514';
    END IF;
    NEW.version := OLD.version + 1;
  END IF;
  NEW."recordedAt" := clock_timestamp();
  RETURN NEW;
END
$guard$;

CREATE FUNCTION public.position_ownership_history_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $guard$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'ownership history is append-only' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT FROM public."TrackedPositionOwnership" h
    WHERE (h."trackedPositionId", h.version, h."candidateOrderIntentId", h.state,
           h."transitionEvidence", h."recordedAt") =
          (NEW."trackedPositionId", NEW.version, NEW."candidateOrderIntentId", NEW."nextState",
           NEW.evidence, NEW."recordedAt")
  ) OR NOT (
    (NEW.version = 1 AND NEW."priorState" IS NULL)
    OR (NEW.version > 1 AND EXISTS (
      SELECT FROM public."TrackedPositionOwnershipTransition" p
      WHERE p."trackedPositionId" = NEW."trackedPositionId"
        AND p.version = NEW.version - 1 AND p."nextState" = NEW."priorState"
    ))
  ) THEN
    RAISE EXCEPTION 'ownership history must match the atomic head advance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;

CREATE FUNCTION public.position_ownership_append_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $append$
BEGIN
  INSERT INTO public."TrackedPositionOwnershipTransition"
    ("trackedPositionId", version, "candidateOrderIntentId", "priorState", "nextState", evidence, "recordedAt")
  VALUES (NEW."trackedPositionId", NEW.version, NEW."candidateOrderIntentId",
    CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.state END, NEW.state, NEW."transitionEvidence", NEW."recordedAt");
  RETURN NEW;
END
$append$;

CREATE TRIGGER "TrackedPositionOwnership_guard" BEFORE INSERT OR UPDATE OR DELETE
  ON "TrackedPositionOwnership" FOR EACH ROW EXECUTE FUNCTION public.position_ownership_guard();
CREATE TRIGGER "TrackedPositionOwnership_truncate_guard" BEFORE TRUNCATE
  ON "TrackedPositionOwnership" FOR EACH STATEMENT EXECUTE FUNCTION public.position_ownership_guard();
CREATE TRIGGER "TrackedPositionOwnership_append" AFTER INSERT OR UPDATE
  ON "TrackedPositionOwnership" FOR EACH ROW EXECUTE FUNCTION public.position_ownership_append_history();
CREATE TRIGGER "TrackedPositionOwnershipTransition_guard" BEFORE INSERT OR UPDATE OR DELETE
  ON "TrackedPositionOwnershipTransition" FOR EACH ROW EXECUTE FUNCTION public.position_ownership_history_guard();
CREATE TRIGGER "TrackedPositionOwnershipTransition_truncate_guard" BEFORE TRUNCATE
  ON "TrackedPositionOwnershipTransition" FOR EACH STATEMENT EXECUTE FUNCTION public.position_ownership_history_guard();

-- Revoke default DML grants, including any custom migration-role defaults.
DO $protect$
DECLARE entry record;
BEGIN
  FOR entry IN
    SELECT DISTINCT c.relname, CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
      ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
    WHERE c.oid IN ('public."TrackedPositionOwnership"'::regclass,
                    'public."TrackedPositionOwnershipTransition"'::regclass)
      AND acl.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE public.%I FROM %s CASCADE',
      entry.relname, entry.grantee);
  END LOOP;
END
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

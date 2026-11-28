-- Phase 4A.2C3C.1B.2A. A withdrawal resolves an unarmed dispatch pair.
-- The database validates the ordered writes; only test fixtures perform them in this phase.
SET LOCAL lock_timeout = '15s';

CREATE FUNCTION external_signal_validate_never_sent_withdrawal(r "ExternalSignalBrokerSendResolution")
RETURNS "ExternalSignalBrokerSendResolution" LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  tv "ExternalSignalBrokerDispatchConsumption"%ROWTYPE;
  mi "MarketPolicyBrokerDispatchConsumption"%ROWTYPE;
  d "MarketPolicyBrokerDispatchDecision"%ROWTYPE;
  p "ExternalSignalBrokerSendPermission"%ROWTYPE;
  o "ExternalSignalEntryExecutionObligation"%ROWTYPE;
  w "ExternalSignalBrokerWorkerClaim"%ROWTYPE;
  i "OrderIntent"%ROWTYPE;
  c "EntryExposureClaim"%ROWTYPE;
  ac "ExternalSignalTradeCycleAccount"%ROWTYPE;
  a "ExternalSignalEntryExecutionAuthorization"%ROWTYPE;
  s "Signal"%ROWTYPE;
  effective_deadline timestamptz;
  stamp timestamptz;
  reason text;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_REQUIRES_READ_COMMITTED';
  END IF;
  IF r."resolutionTransactionId" IS NOT NULL OR r."resolvedAt" IS NOT NULL OR r."preResolutionFenceVersion" IS NOT NULL THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_FIELDS_DATABASE_STAMPED';
  END IF;
  SELECT * INTO tv FROM "ExternalSignalBrokerDispatchConsumption" WHERE id=r."tradingViewDispatchConsumptionId";
  SELECT * INTO mi FROM "MarketPolicyBrokerDispatchConsumption" WHERE id=r."marketPolicyDispatchConsumptionId";
  IF tv.id IS NULL OR mi.id IS NULL OR
    ROW(tv."orderIntentId", tv."marketPolicyDispatchConsumptionId", mi."orderIntentId") IS DISTINCT FROM
    ROW(r."orderIntentId", mi.id, r."orderIntentId") THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_PAIR_MISMATCH';
  END IF;

  PERFORM external_signal_lock_dispatch_graph(r."orderIntentId", mi."decisionId");
  SELECT version INTO r."preResolutionFenceVersion" FROM "ExternalSignalDispatchFence"
    WHERE "orderIntentId"=r."orderIntentId" FOR UPDATE;
  SELECT * INTO d FROM "MarketPolicyBrokerDispatchDecision" WHERE id=mi."decisionId";
  SELECT * INTO p FROM "ExternalSignalBrokerSendPermission" WHERE "orderIntentId"=r."orderIntentId" FOR SHARE;
  SELECT * INTO o FROM "ExternalSignalEntryExecutionObligation" WHERE id=tv."executionObligationId";
  SELECT * INTO w FROM "ExternalSignalBrokerWorkerClaim" WHERE id=tv."workerClaimId";
  SELECT * INTO i FROM "OrderIntent" WHERE id=r."orderIntentId";
  SELECT * INTO c FROM "EntryExposureClaim" WHERE "orderIntentId"=i.id;
  SELECT * INTO ac FROM "ExternalSignalTradeCycleAccount" WHERE id=o."accountCycleId";
  SELECT * INTO a FROM "ExternalSignalEntryExecutionAuthorization" WHERE id=o."authorizationId";
  SELECT * INTO s FROM "Signal" WHERE id=o."entrySignalId";
  IF r."preResolutionFenceVersion" IS NULL OR d.id IS NULL OR o.id IS NULL OR w.id IS NULL OR
     i.id IS NULL OR c.id IS NULL OR ac.id IS NULL OR a.id IS NULL OR s.id IS NULL OR
     ROW(d."orderIntentId", d."clientOrderId", mi."clientOrderId", tv."clientOrderId", o."clientOrderId", w."clientOrderId")
       IS DISTINCT FROM ROW(i.id, i."clientOrderId", i."clientOrderId", i."clientOrderId", i."clientOrderId", i."clientOrderId") OR
     ROW(o."orderIntentId", w."orderIntentId", w."executionObligationId", w."accountCycleId", w."rolloutGenerationId", w."dispatchStateVersion")
       IS DISTINCT FROM ROW(i.id, i.id, o.id, ac.id, tv."rolloutGenerationId", tv."dispatchStateVersion") OR
     ROW(o."authorizationId", o."rolloutGenerationId", o."sourceCycleId", o."entrySignalRouteId", s."externalSignalTradeCycleId")
       IS DISTINCT FROM ROW(tv."executionAuthorizationId", tv."rolloutGenerationId", ac."externalSignalTradeCycleId", ac."entrySignalRouteId", o."sourceCycleId") OR
     ROW(i."externalSignalAccountCycleId", ac."entryOrderIntentId", i."tradingAccountId", i."tradingAccountSubscriptionId", i."subscriptionId")
       IS DISTINCT FROM ROW(ac.id, i.id, ac."tradingAccountId", ac."tradingAccountSubscriptionId", ac."subscriptionId") OR
     ROW(c."tradingAccountId", c."securityId", a."tradingAccountId", a."tradingAccountSubscriptionId", a."subscriptionId", a."securityId", a."authorizationFingerprint")
       IS DISTINCT FROM ROW(ac."tradingAccountId", ac."securityId", ac."tradingAccountId", ac."tradingAccountSubscriptionId", ac."subscriptionId", ac."securityId", o."authorizationFingerprint") OR
     ROW(i.side,i.source,i.status,c.status,s.event) IS DISTINCT FROM
       ROW('buy'::text,'tradingview'::text,'submitting'::text,'ENTRY_SUBMITTING'::text,'ENTRY_LONG'::"SignalEvent") OR
     c."releasedAt" IS NOT NULL OR c."trackedPositionId" IS NOT NULL OR i."trackedPositionId" IS NOT NULL OR ac."trackedPositionId" IS NOT NULL OR
     NOT EXISTS (SELECT 1 FROM "TradingAccount" WHERE id=i."tradingAccountId" AND environment='PAPER') OR
     NOT EXISTS (SELECT 1 FROM "EntryExposureClaimEvent" e WHERE e."claimId"=c.id AND e."eventType"='WORKER_CLAIMED_FOR_SUBMISSION'
       AND e."evidenceJson"->'workerClaimId'=to_jsonb(w.id)) THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_GRAPH_MISMATCH';
  END IF;

  IF d.outcome <> 'ALLOWED' OR d."dispatchDisposition" <> 'DISPATCH_AUTHORIZED' OR
     d."dispatchExpiresAt" IS NULL OR d."dispatchExpiresAt" <= d."evaluatedAt" OR
     tv."authorizationDeadlineAt" <= tv."authorizedAt" THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_INVALID_DEADLINE';
  END IF;
  effective_deadline := least(tv."authorizationDeadlineAt", d."dispatchExpiresAt");
  IF r."permissionId" IS DISTINCT FROM p.id OR (p.id IS NOT NULL AND (
    ROW(p."tradingViewDispatchConsumptionId", p."marketPolicyDispatchConsumptionId", p."marketPolicyDispatchDecisionId",
        p."executionObligationId", p."workerClaimId", p."entryExposureClaimId", p."tradingAccountId", p."securityId",
        p."executionAuthorizationId", p."clientOrderId", p."effectiveDeadlineAt") IS DISTINCT FROM
    ROW(tv.id, mi.id, d.id, o.id, w.id, c.id, i."tradingAccountId", c."securityId", a.id, i."clientOrderId", effective_deadline)
    OR r."preResolutionFenceVersion" < p."prePermissionFenceVersion" + 1)) THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_PERMISSION_MISMATCH';
  END IF;

  IF EXISTS (SELECT 1 FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=i.id)
     OR EXISTS (SELECT 1 FROM "EntryExposureClaimEvent" e WHERE e."claimId"=c.id
       AND e."eventType" IN ('ADAPTER_INVOCATION_STARTED','NOT_SENT_EVIDENCE_RECORDED','DISPATCH_OUTCOME_RECORDED','BROKER_DELIVERY_UNCERTAIN','RELEASED_NO_BROKER_EXPOSURE'))
     OR EXISTS (SELECT 1 FROM "MarketPolicyBrokerUnenforcedDispatch" WHERE "orderIntentId"=i.id)
     OR EXISTS (SELECT 1 FROM "OrderIntentBrokerOpportunityEvent" e WHERE e."orderIntentId"=i.id
       AND e."eventType" NOT IN ('OPPORTUNITY_CAPTURED','DEFERRED','MISSING_OBSERVATION'))
     OR EXISTS (SELECT 1 FROM external_signal_marked_intent_broker_evidence(i.id)) THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_PRIOR_RESOLUTION_OR_DELIVERY_EVIDENCE';
  END IF;

  stamp := clock_timestamp();
  IF stamp >= effective_deadline THEN
    reason := 'DEADLINE_EXPIRED';
  ELSIF a.status='REVOKED' AND a."revokedAt" IS NOT NULL THEN
    reason := 'EXECUTION_AUTHORIZATION_REVOKED';
  ELSIF EXISTS (SELECT 1 FROM "Signal" WHERE "externalSignalTradeCycleId"=o."sourceCycleId" AND event='EXIT_LONG') THEN
    reason := 'EXIT_ACCEPTED';
  ELSE
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_NO_DEFINITIVE_REASON';
  END IF;
  r."resolvedAt" := stamp;
  r."resolutionTransactionId" := pg_current_xact_id();
  r."evidenceJson" := jsonb_build_object('reason',reason,'effectiveDeadlineAt',effective_deadline);
  RETURN r;
END $$;

-- Only the withdrawal arm is added to the accepted resolution trigger.
DO $$
DECLARE definition text; original text :=
  'IF NEW.outcome <> ''CONSUMED'' THEN RAISE EXCEPTION ''TRADINGVIEW_WITHDRAWAL_DISABLED_C3C1B1''; END IF;';
BEGIN
  SELECT pg_get_functiondef('external_signal_broker_send_resolution_guard()'::regprocedure) INTO definition;
  IF strpos(definition, original)=0 THEN RAISE EXCEPTION 'unexpected send resolution guard'; END IF;
  EXECUTE replace(definition, original,
    'IF NEW.outcome = ''WITHDRAWN_NEVER_SENT'' THEN RETURN external_signal_validate_never_sent_withdrawal(NEW); END IF;');
END $$;

-- A phase is usable only in the transaction that inserted the immutable resolution, at
-- its exact expected fence. Claim/event triggers retain their existing fence writes.
CREATE FUNCTION external_signal_withdrawal_phase(p_intent integer, p_delta bigint) RETURNS integer
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT r.id FROM "ExternalSignalBrokerSendResolution" r
  JOIN "ExternalSignalDispatchFence" f ON f."orderIntentId"=r."orderIntentId"
  WHERE r."orderIntentId"=p_intent AND r.outcome='WITHDRAWN_NEVER_SENT'
    AND r."resolutionTransactionId"=pg_current_xact_id_if_assigned()
    AND f.version=r."preResolutionFenceVersion"+p_delta
$$;

DO $$
DECLARE definition text; original text; replacement text;
BEGIN
  SELECT pg_get_functiondef('external_signal_c2_not_sent_evidence_guard()'::regprocedure) INTO definition;
  original := 'producer := NEW."evidenceJson"->>''producer'';';
  replacement := $patch$
  producer := NEW."evidenceJson"->>'producer';
  IF producer='TRADINGVIEW_C3C_WITHDRAWAL' THEN
    -- The earlier C2 no-op claim update has already advanced the fence once.
    IF intent_status <> 'submitting' OR claim_status <> 'ENTRY_SUBMITTING'
       OR external_signal_withdrawal_phase(intent_id,1) IS NULL THEN
      RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_NOT_SENT_PHASE_INVALID';
    END IF;
    NEW."evidenceJson" := jsonb_build_object('producer',producer,'workerClaimId',worker_id,
      'withdrawalResolutionId',external_signal_withdrawal_phase(intent_id,1));
    RETURN NEW;
  END IF;
$patch$;
  IF strpos(definition, original)=0 THEN RAISE EXCEPTION 'unexpected not-sent guard'; END IF;
  EXECUTE replace(definition, original, replacement);

  SELECT pg_get_functiondef('external_signal_order_intent_dispatch_quarantine()'::regprocedure) INTO definition;
  original := 'IF NEW.status IS DISTINCT FROM OLD.status OR NEW."blockReason" IS DISTINCT FROM OLD."blockReason" THEN RAISE EXCEPTION ''consumed TradingView dispatch lifecycle is quarantined pending C3 validated broker evidence''; END IF;';
  replacement := $patch$
      IF (NEW.status IS DISTINCT FROM OLD.status OR NEW."blockReason" IS DISTINCT FROM OLD."blockReason")
        AND NOT (OLD.status='submitting' AND NEW.status='blocked'
          AND NEW."blockReason" IS NOT DISTINCT FROM 'TRADINGVIEW_C3C_WITHDRAWAL'
          AND NEW."rawRequestJson" IS NOT DISTINCT FROM OLD."rawRequestJson"
          AND not_sent AND NOT broker_evidence AND external_signal_withdrawal_phase(OLD.id,2) IS NOT NULL)
      THEN RAISE EXCEPTION 'consumed TradingView dispatch lifecycle is quarantined pending C3 validated broker evidence'; END IF;
$patch$;
  IF strpos(definition, original)=0 THEN RAISE EXCEPTION 'unexpected intent quarantine guard'; END IF;
  EXECUTE replace(definition, original, replacement);

  SELECT pg_get_functiondef('external_signal_exposure_claim_c2_guard()'::regprocedure) INTO definition;
  original := 'BEGIN';
  replacement := 'withdrawal_release boolean; BEGIN';
  definition := replace(definition, original, replacement);
  original := 'contradictory := possible_delivery';
  replacement := $patch$
  withdrawal_release := OLD.status='ENTRY_SUBMITTING' AND OLD."releasedAt" IS NULL
    AND NEW.status='RELEASED' AND NEW."releasedAt" IS NOT NULL
    AND NEW."releaseReason" IS NOT DISTINCT FROM 'TRADINGVIEW_C3C_WITHDRAWAL'
    AND NEW."trackedPositionId" IS NULL AND intent_status='blocked' AND owned_not_sent
    AND external_signal_withdrawal_phase(NEW."orderIntentId",3) IS NOT NULL;
  contradictory := possible_delivery
$patch$;
  IF strpos(definition, original)=0 THEN RAISE EXCEPTION 'unexpected claim evidence guard'; END IF;
  definition := replace(definition, original, replacement);
  original := 'OR EXISTS (SELECT 1 FROM "ExternalSignalBrokerDispatchConsumption" c WHERE c."orderIntentId"=NEW."orderIntentId")
    OR EXISTS (SELECT 1 FROM "MarketPolicyBrokerDispatchConsumption" c WHERE c."orderIntentId"=NEW."orderIntentId")';
  replacement := 'OR (NOT withdrawal_release AND (EXISTS (SELECT 1 FROM "ExternalSignalBrokerDispatchConsumption" c WHERE c."orderIntentId"=NEW."orderIntentId")
    OR EXISTS (SELECT 1 FROM "MarketPolicyBrokerDispatchConsumption" c WHERE c."orderIntentId"=NEW."orderIntentId")))';
  IF strpos(definition, original)=0 OR strpos(definition,'IF consumed AND (NEW.status')=0 THEN
    RAISE EXCEPTION 'unexpected claim consumption guard';
  END IF;
  EXECUTE replace(replace(definition, original, replacement), 'IF consumed AND (NEW.status',
    'IF consumed AND NOT withdrawal_release AND (NEW.status');
END $$;

CREATE FUNCTION external_signal_withdrawal_release_audit() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE c "EntryExposureClaim"%ROWTYPE; resolution_id integer;
BEGIN
  SELECT * INTO c FROM "EntryExposureClaim" WHERE id=NEW."claimId";
  IF NOT EXISTS (SELECT 1 FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=c."orderIntentId"
       AND outcome='WITHDRAWN_NEVER_SENT') THEN
    IF NEW."evidenceJson"->>'producer'='TRADINGVIEW_C3C_WITHDRAWAL' THEN
      RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_RELEASE_AUDIT_WITHOUT_RESOLUTION';
    END IF;
    RETURN NEW;
  END IF;
  resolution_id := external_signal_withdrawal_phase(c."orderIntentId",4);
  IF resolution_id IS NULL OR c.status<>'RELEASED' OR c."releasedAt" IS NULL
     OR c."releaseReason" IS DISTINCT FROM 'TRADINGVIEW_C3C_WITHDRAWAL' THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_RELEASE_AUDIT_PHASE_INVALID';
  END IF;
  NEW."evidenceJson" := jsonb_build_object('producer','TRADINGVIEW_C3C_WITHDRAWAL','withdrawalResolutionId',resolution_id);
  RETURN NEW;
END $$;

CREATE TRIGGER "EntryExposureClaimEvent_zz_c3c_withdrawal_release_audit"
  BEFORE INSERT ON "EntryExposureClaimEvent" FOR EACH ROW WHEN (NEW."eventType"='RELEASED_NO_BROKER_EXPOSURE')
  EXECUTE FUNCTION external_signal_withdrawal_release_audit();

CREATE FUNCTION external_signal_withdrawal_complete() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE r "ExternalSignalBrokerSendResolution"%ROWTYPE;
BEGIN
  SELECT * INTO r FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=NEW."orderIntentId"
    AND outcome='WITHDRAWN_NEVER_SENT' AND "resolutionTransactionId"=pg_current_xact_id_if_assigned();
  IF r.id IS NULL THEN RETURN NULL; END IF;
  IF external_signal_withdrawal_phase(r."orderIntentId",5) IS DISTINCT FROM r.id OR NOT EXISTS (
    SELECT 1 FROM "OrderIntent" i JOIN "EntryExposureClaim" c ON c."orderIntentId"=i.id
    JOIN "EntryExposureClaimEvent" n ON n."claimId"=c.id AND n."eventType"='NOT_SENT_EVIDENCE_RECORDED'
    JOIN "EntryExposureClaimEvent" e ON e."claimId"=c.id AND e."eventType"='RELEASED_NO_BROKER_EXPOSURE'
    WHERE i.id=r."orderIntentId" AND i.status='blocked' AND i."blockReason"='TRADINGVIEW_C3C_WITHDRAWAL'
      AND c.status='RELEASED' AND c."releasedAt" IS NOT NULL AND c."releaseReason"='TRADINGVIEW_C3C_WITHDRAWAL'
      AND n."evidenceJson"->'withdrawalResolutionId'=to_jsonb(r.id)
      AND e."evidenceJson"->'withdrawalResolutionId'=to_jsonb(r.id)
  ) THEN RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_INCOMPLETE_OR_INEXACT_FENCE'; END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER "ExternalSignalBrokerSendResolution_c3c_withdrawal_complete"
  AFTER INSERT ON "ExternalSignalBrokerSendResolution" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.outcome='WITHDRAWN_NEVER_SENT') EXECUTE FUNCTION external_signal_withdrawal_complete();
CREATE CONSTRAINT TRIGGER "ExternalSignalDispatchFence_c3c_withdrawal_exact_delta"
  AFTER UPDATE ON "ExternalSignalDispatchFence" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION external_signal_withdrawal_complete();

-- Dispatch-outcome evidence uses the same intent row as the withdrawal lock graph.
-- After release, a marked intent cannot acquire contradictory opportunity evidence.
CREATE FUNCTION external_signal_withdrawal_opportunity_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT external_signal_marked_intent(NEW."orderIntentId") OR EXISTS (
    SELECT 1 FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=NEW."orderIntentId" AND outcome='CONSUMED'
  ) THEN RETURN NEW; END IF;
  PERFORM 1 FROM "OrderIntent" WHERE id=NEW."orderIntentId" FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "ExternalSignalBrokerSendResolution" WHERE "orderIntentId"=NEW."orderIntentId"
      AND outcome='WITHDRAWN_NEVER_SENT') THEN
    RAISE EXCEPTION 'TRADINGVIEW_WITHDRAWAL_CONTRADICTORY_OPPORTUNITY';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "OrderIntentBrokerOpportunityEvent_c3c_withdrawal_guard"
  BEFORE INSERT ON "OrderIntentBrokerOpportunityEvent" FOR EACH ROW
  WHEN (NEW."eventType" NOT IN ('OPPORTUNITY_CAPTURED','DEFERRED','MISSING_OBSERVATION'))
  EXECUTE FUNCTION external_signal_withdrawal_opportunity_guard();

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

BEGIN;

-- Supersession compares acquisition windows directly. Keep the existing signature for readers.
CREATE OR REPLACE FUNCTION b1_newer_covering_attempt(attempt_id uuid, opened_at timestamp, sampled_at timestamp)
RETURNS boolean LANGUAGE sql STABLE
AS $$
  SELECT EXISTS (
    SELECT FROM "BrokerEvidenceAttempt" a JOIN "BrokerEvidenceAttempt" newer
      ON newer."accountId" = a."accountId" AND newer."brokerAccountId" = a."brokerAccountId"
      AND newer.namespace = a.namespace AND newer.environment = a.environment
    JOIN "BrokerEvidenceTerminal" terminal ON terminal."attemptId" = newer.id
    JOIN "BrokerEvidencePage" page ON page."attemptId" = newer.id
    WHERE a.id = attempt_id AND (newer."startedAt", newer.id) > (a."startedAt", a.id)
      AND terminal.outcome = 'TRAVERSAL_EXHAUSTED' AND terminal."endedAt" >= sampled_at
      AND NOT page.rejected AND cardinality(page."factIds") = 0
      AND NOT newer.query ?| ARRAY['orderId', 'activityTypes']
      AND b1_query_instant(newer.query->>'after') <= b1_query_instant(a.query->>'after')
      AND b1_query_instant(newer.query->>'until') >= greatest(
        b1_query_instant(a.query->>'until'), extract(epoch FROM sampled_at AT TIME ZONE 'UTC'))
  );
$$;

CREATE OR REPLACE FUNCTION b1_guard_diagnostic() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE d "PositionQuantityDiagnostic"; p "TrackedPosition"; a "BrokerEvidenceAttempt";
  prior "PositionQuantityObservation"; account "TradingAccount"; terminal "BrokerEvidenceTerminal";
  attribution jsonb; has_buy boolean; expected_buy boolean; scan_complete boolean; bad_activity boolean; mismatch boolean; net numeric;
  conflict boolean; versions boolean; disappearance boolean; inconsistency boolean; rejected_page boolean; historical_activity boolean;
  opening_coverage boolean; corroborated boolean; cumulative_gap boolean; known_attributable_omission boolean;
  sampled_at timestamp;
  incomplete boolean; applicable boolean; predecessor_proven boolean; superseded boolean; aggregate numeric;
  generation_key bigint; exposure_key bigint;
BEGIN
  IF TG_TABLE_NAME = 'PositionQuantityDiagnostic' THEN
    SELECT * INTO d FROM jsonb_populate_record(NULL::"PositionQuantityDiagnostic", to_jsonb(NEW));
  ELSE
    SELECT * INTO STRICT d FROM "PositionQuantityDiagnostic" WHERE "positionId" = NEW."positionId";
  END IF;
  generation_key := hashtextextended('b1-evidence:' || d."accountId", 0);
  exposure_key := hashtextextended('entry-exposure:' || d."accountId" || ':' || d."securityId", 0);
  IF EXISTS (
    SELECT FROM pg_locks l JOIN "TradingAccount" account_lock ON
      l.classid::bigint = (hashtextextended('b1-evidence:' || account_lock.id, 0) >> 32 & 4294967295)
      AND l.objid::bigint = (hashtextextended('b1-evidence:' || account_lock.id, 0) & 4294967295)
    WHERE l.pid = pg_backend_pid() AND l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted
  ) THEN
    RAISE EXCEPTION 'B1 publication cannot acquire exposure after generation';
  END IF;
  SELECT * INTO STRICT account FROM "TradingAccount" WHERE id = d."accountId" FOR KEY SHARE;
  PERFORM FROM "Security" WHERE id = d."securityId" FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(exposure_key);
  SELECT * INTO STRICT p FROM "TrackedPosition" WHERE id = d."positionId" FOR NO KEY UPDATE;
  IF p."tradingAccountId" IS DISTINCT FROM d."accountId" OR p."securityId" <> d."securityId"
    OR p."openedAt" <> d."openedAt" OR p.broker <> 'alpaca' OR d.broker <> p.broker
    OR d.namespace <> 'ALPACA_TRADING' OR account.broker <> 'ALPACA' OR account.environment <> d.environment THEN
    RAISE EXCEPTION 'Invalid B1 episode scope';
  END IF;
  IF TG_TABLE_NAME = 'PositionQuantityDiagnostic' THEN RETURN NEW; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'B1 diagnostic publication requires READ COMMITTED';
  END IF;

  PERFORM FROM "OrderIntent" i WHERE i."tradingAccountId" = d."accountId"
    AND (i."trackedPositionId" = p.id OR i.id IN (
      SELECT c."orderIntentId" FROM "EntryExposureClaim" c WHERE c."trackedPositionId" = p.id
        AND c."tradingAccountId" = d."accountId"
    )) ORDER BY i.id FOR SHARE;
  PERFORM FROM "EntryExposureClaim" c WHERE c."tradingAccountId" = d."accountId"
    AND c."trackedPositionId" = p.id ORDER BY c.id FOR SHARE;
  PERFORM FROM "BrokerOrder" o WHERE o."tradingAccountId" = d."accountId"
    AND o."trackedPositionId" = p.id ORDER BY o.id FOR SHARE;

  SELECT * INTO STRICT a FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId" FOR KEY SHARE;
  IF a."accountId" <> d."accountId" OR a.environment <> d.environment OR a.namespace <> d.namespace
    OR a."brokerAccountId" IS DISTINCT FROM account."brokerAccountId" THEN
    RAISE EXCEPTION 'Invalid B1 acquisition scope for diagnostic';
  END IF;

  PERFORM pg_advisory_xact_lock(generation_key);
  SELECT * INTO prior FROM "PositionQuantityObservation" WHERE "positionId" = d."positionId" ORDER BY version DESC LIMIT 1;
  IF NEW.version <> coalesce(prior.version, 0) + 1 OR prior.state = 'CLOSED'
    OR NEW.generation <> coalesce((SELECT max(version) FROM "BrokerEvidenceGeneration" WHERE "accountId" = d."accountId"), 0)
    OR NEW.sample IS DISTINCT FROM jsonb_build_object('status', p.status, 'qty', p.qty, 'lastSyncedAt', p."lastSyncedAt",
      'closedAt', p."closedAt", 'rawPositionJson', p."rawPositionJson") THEN
    RAISE EXCEPTION 'Stale or invalid B1 diagnostic version or sample';
  END IF;
  IF NEW.reason <> 'DERIVE' OR NEW.state <> 'UNVERIFIED' OR NEW.evidence <> '{}'
    OR NEW.aggregate IS NOT NULL OR NEW.attributable IS NOT NULL THEN
    RAISE EXCEPTION 'B1 diagnostic classification is database derived';
  END IF;
  SELECT * INTO terminal FROM "BrokerEvidenceTerminal" WHERE "attemptId" = a.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'B1 diagnostics require a terminal acquisition'; END IF;

  sampled_at := greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt"));
  applicable := coalesce(NOT a.query ?| ARRAY['orderId', 'activityTypes']
    AND b1_instant(a.query->>'until') >= greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")) AT TIME ZONE 'UTC'
    AND terminal."endedAt" >= sampled_at, false);
  superseded := b1_newer_covering_attempt(a.id, p."openedAt", sampled_at);
  predecessor_proven := EXISTS (
    SELECT FROM "BrokerEvidenceAttempt" source
    JOIN "BrokerEvidenceTerminal" t ON t."attemptId" = source.id
    JOIN "BrokerEvidencePage" page ON page."attemptId" = source.id
    WHERE source.id = a."predecessorId" AND t.outcome = 'TRAVERSAL_EXHAUSTED'
      AND source."accountId" = a."accountId" AND source."brokerAccountId" = a."brokerAccountId"
      AND source.environment = a.environment AND source.namespace = a.namespace
      AND source.query - ARRAY['after', 'until'] = a.query - ARRAY['after', 'until']
      AND b1_query_instant(source.query->>'after') = b1_query_instant(a.query->>'after')
      AND b1_query_instant(source.query->>'until') = b1_query_instant(a.query->>'until')
      AND NOT page.rejected AND cardinality(page."factIds") = 0
  );
  scan_complete := terminal.outcome = 'TRAVERSAL_EXHAUSTED' AND applicable AND NOT superseded
    AND EXISTS (SELECT FROM "BrokerEvidencePage" page WHERE page."attemptId" = a.id
      AND NOT page.rejected AND cardinality(page."factIds") = 0);

  SELECT EXISTS (
    SELECT FROM "BrokerEvidenceFact" f
    WHERE f."accountId" = d."accountId" AND f."brokerAccountId" = a."brokerAccountId"
      AND f.environment = d.environment AND f.namespace = d.namespace
    GROUP BY f."activityId"
    HAVING (count(DISTINCT b1_normalized_fact(f.facts)) > 1 OR bool_or(b1_normalized_fact(f.facts) IS NULL))
      AND bool_or(b1_relevant_symbol(f.facts->>'symbol', p.symbol))
  ) INTO versions;
  SELECT coalesce(bool_or(g.reason = 'ACTIVITY_DISAPPEARED'), false),
    coalesce(bool_or(g.reason = 'INCONSISTENT'), false)
  INTO disappearance, inconsistency
  FROM "BrokerEvidenceGeneration" g JOIN "BrokerEvidenceAttempt" source ON source.id = g."attemptId"
  WHERE g."accountId" = d."accountId" AND g.version <= NEW.generation
    AND source."brokerAccountId" = a."brokerAccountId" AND source.environment = d.environment AND source.namespace = d.namespace;
  SELECT EXISTS (
    SELECT FROM "BrokerEvidenceAttempt" source JOIN "BrokerEvidencePage" page ON page."attemptId" = source.id
    WHERE source."accountId" = d."accountId" AND source."brokerAccountId" = a."brokerAccountId"
      AND source.environment = d.environment AND source.namespace = d.namespace AND page.rejected
  ) INTO rejected_page;

  attribution := b1_attribution(d."accountId", d."positionId", d."securityId", p.symbol);
  SELECT EXISTS (
    SELECT FROM "BrokerEvidenceFact" f CROSS JOIN LATERAL (SELECT b1_normalized_fact(f.facts) AS fact) normalized
    WHERE f."accountId" = d."accountId" AND f."brokerAccountId" = a."brokerAccountId"
      AND f.environment = d.environment AND f.namespace = d.namespace
      AND b1_relevant_symbol(fact->>'symbol', p.symbol)
      AND (fact IS NULL OR NOT fact ? 'transaction_time' OR b1_instant(fact->>'transaction_time') BETWEEN
        (p."openedAt" AT TIME ZONE 'UTC') AND (greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")) AT TIME ZONE 'UTC'))
      AND (fact IS NULL OR fact->>'activity_type' <> 'FILL' OR NOT EXISTS (
        SELECT FROM jsonb_array_elements(attribution->'orders') AS o
        WHERE fact->>'symbol' = upper(p.symbol) AND o->>'orderId' = fact->>'order_id' AND o->>'side' = fact->>'side'
          AND (fact->>'side' = 'sell' OR (attribution #>> '{claim,status}' = 'POSITION_OPEN'
            AND o->>'intentId' = attribution #>> '{claim,intentId}'))
      ))
  ) INTO historical_activity;
  WITH scoped AS (
    SELECT b1_normalized_fact(f.facts) AS fact,
      bool_or(EXISTS (SELECT FROM "BrokerEvidencePageFact" source
        WHERE source."attemptId" = a."predecessorId" AND source."factId" = f.id)) AS repeated
    FROM "BrokerEvidencePageFact" link JOIN "BrokerEvidenceFact" f ON f.id = link."factId"
    WHERE link."attemptId" = a.id
    GROUP BY b1_normalized_fact(f.facts)
  ), assessed AS (
    SELECT fact, repeated, (SELECT count(*) FROM jsonb_array_elements(attribution->'orders') AS o
      WHERE fact->>'symbol' = upper(p.symbol) AND o->>'orderId' = fact->>'order_id' AND o->>'side' = fact->>'side'
        AND (fact->>'side' = 'sell' OR (attribution #>> '{claim,status}' = 'POSITION_OPEN'
          AND o->>'intentId' = attribution #>> '{claim,intentId}'))) AS matches
    FROM scoped WHERE b1_relevant_symbol(fact->>'symbol', p.symbol)
  ), fills AS (
    SELECT fact, repeated, fact->>'order_id' AS order_id, fact->>'side' AS side,
      (fact->>'qty')::numeric AS qty, (fact->>'cum_qty')::numeric AS cumulative
    FROM assessed WHERE fact->>'activity_type' = 'FILL' AND matches = 1
  ), intervals AS (
    SELECT *, lag(cumulative, 1, 0::numeric) OVER (PARTITION BY order_id, side ORDER BY cumulative, fact) AS previous
    FROM fills
  )
  SELECT coalesce(bool_or(side = 'buy'), false),
    coalesce(sum(CASE WHEN side = 'buy' THEN qty ELSE -qty END), 0),
    coalesce(bool_or(cumulative < qty OR cumulative - qty < previous), false)
      OR EXISTS (SELECT FROM assessed WHERE fact IS NULL OR fact->>'activity_type' <> 'FILL' OR matches <> 1),
    coalesce(bool_or(cumulative IS NULL OR cumulative - qty > previous), false),
    coalesce(bool_and(
      b1_query_instant(fact->>'transaction_time') <= extract(epoch FROM sampled_at AT TIME ZONE 'UTC')
      AND (NOT fact ? 'created_at' OR (
        b1_query_instant(fact->>'created_at') > b1_query_instant(a.query->>'after')
        AND b1_query_instant(fact->>'created_at') < b1_query_instant(a.query->>'until')
      ))
      AND repeated
    ), false)
  INTO has_buy, net, bad_activity, cumulative_gap, corroborated FROM intervals;

  -- An exhausted query cannot establish an absent opening execution. Also refuse
  -- quantity attribution if a known attributable fill through the sample is absent.
  SELECT EXISTS (
    SELECT FROM "BrokerEvidenceFact" f CROSS JOIN LATERAL (SELECT b1_normalized_fact(f.facts) AS fact) normalized
    WHERE f."accountId" = d."accountId" AND f."brokerAccountId" = a."brokerAccountId"
      AND f.environment = d.environment AND f.namespace = d.namespace
      AND fact->>'symbol' = upper(p.symbol) AND fact->>'activity_type' = 'FILL'
      AND b1_query_instant(fact->>'transaction_time') <= extract(epoch FROM sampled_at AT TIME ZONE 'UTC')
      AND EXISTS (
        SELECT FROM jsonb_array_elements(attribution->'orders') o
        WHERE o->>'side' = fact->>'side' AND o->>'orderId' = fact->>'order_id'
          AND (fact->>'side' = 'sell' OR o->>'intentId' = attribution #>> '{claim,intentId}')
      )
      AND NOT EXISTS (SELECT FROM "BrokerEvidencePageFact" link WHERE link."attemptId" = a.id AND EXISTS (
      SELECT FROM "BrokerEvidenceFact" observed WHERE observed.id = link."factId"
        AND b1_normalized_fact(observed.facts) = fact
    ))
  ) INTO known_attributable_omission;

  conflict := versions OR disappearance OR inconsistency OR rejected_page OR bad_activity OR historical_activity;
  IF jsonb_typeof(p."rawPositionJson"->'qty') = 'string'
    AND p."rawPositionJson"->>'qty' ~ '^-?[0-9]{1,20}(\.[0-9]{1,18})?$' THEN
    aggregate := (p."rawPositionJson"->>'qty')::numeric;
  END IF;
  expected_buy := attribution #>> '{claim,status}' IS NOT DISTINCT FROM 'POSITION_OPEN'
    AND (SELECT count(*) FROM jsonb_array_elements(attribution->'orders') o
      WHERE o->>'side' = 'buy' AND o->>'intentId' = attribution #>> '{claim,intentId}') = 1;
  opening_coverage := expected_buy AND has_buy AND predecessor_proven AND corroborated
    AND NOT cumulative_gap AND NOT known_attributable_omission AND NOT bad_activity;
  incomplete := NOT scan_complete OR NOT opening_coverage;
  mismatch := NOT incomplete AND NOT conflict AND aggregate IS NOT NULL AND net <> aggregate;
  NEW.state := CASE WHEN p.status = 'closed' THEN 'CLOSED'::"QuantityDiagnosticState"
    WHEN conflict OR mismatch OR prior.state = 'HELD' THEN 'HELD'::"QuantityDiagnosticState"
    ELSE 'UNVERIFIED'::"QuantityDiagnosticState" END;
  NEW.reason := CASE WHEN NEW.state = 'CLOSED' THEN 'POSITION_CLOSED'
    WHEN conflict THEN 'MIXED_OR_UNSUPPORTED_ACTIVITY'
    WHEN mismatch THEN 'OBSERVED_QUANTITY_MISMATCH'
    WHEN prior.state = 'HELD' THEN 'PRIOR_DISCREPANCY_HELD'
    WHEN NOT scan_complete THEN 'INCOMPLETE_ACQUISITION'
    WHEN known_attributable_omission THEN 'OPENING_ENTRY_COVERAGE_UNESTABLISHED'
    WHEN NOT has_buy THEN 'OPENING_ENTRY_EVIDENCE_UNESTABLISHED'
    WHEN NOT opening_coverage THEN 'OPENING_ENTRY_COVERAGE_UNESTABLISHED'
    WHEN aggregate IS NULL THEN 'BROKER_AGGREGATE_UNAVAILABLE'
    ELSE 'PROVIDER_COMPLETENESS_UNPROVEN' END;
  NEW.aggregate := aggregate;
  NEW.attributable := CASE WHEN NOT incomplete AND has_buy AND NOT conflict AND abs(net) < 1e20 THEN net END;
  NEW.evidence := jsonb_build_object('attemptId', a.id, 'attribution', attribution,
    'outcome', terminal.outcome, 'applicable', applicable, 'predecessorCompared', predecessor_proven, 'superseded', superseded,
    'conflict', conflict, 'mismatch', mismatch, 'incomplete', incomplete,
    'traversalComplete', scan_complete, 'coveringScanComplete', scan_complete AND opening_coverage,
    'openingFillCoverage', opening_coverage, 'knownAttributableOmission', known_attributable_omission,
    'corroboratedFills', corroborated, 'cumulativeGap', cumulative_gap,
    'providerCompleteness', 'UNPROVEN', 'expectedOpeningBuy', expected_buy, 'openingBuyObserved', has_buy,
    'factContradiction', versions, 'disappearance', disappearance, 'inconsistency', inconsistency,
    'historicalActivity', historical_activity, 'rejectedPage', rejected_page);
  NEW."contractVersion" := 4;
  NEW."observedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  RETURN NEW;
END;
$$;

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

COMMIT;

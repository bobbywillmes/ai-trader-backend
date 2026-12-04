BEGIN;

-- Keep provider creation bounds distinct from execution instants and preserve fractional precision.
CREATE FUNCTION b1_query_instant(value text) RETURNS numeric LANGUAGE sql STABLE
RETURN CASE WHEN b1_instant(value) IS NOT NULL THEN
  extract(epoch FROM b1_instant(regexp_replace(value, '\.[0-9]+', '')))
  + coalesce(('0.' || substring(value from '\.([0-9]+)'))::numeric, 0)
END;

CREATE OR REPLACE FUNCTION b1_guard_attempt() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM "TradingAccount" WHERE id = NEW."accountId" AND broker = 'ALPACA'
    AND environment = NEW.environment AND "brokerAccountId" = NEW."brokerAccountId" FOR KEY SHARE;
  IF NOT FOUND OR NEW.namespace <> 'ALPACA_TRADING' OR jsonb_typeof(NEW.query) <> 'object'
    OR NEW.query - ARRAY['endpoint', 'contract', 'direction', 'after', 'until', 'pageSize', 'orderId', 'activityTypes'] <> '{}'
    OR NEW.query->'endpoint' IS DISTINCT FROM '"/v2/account/activities"'
    OR NEW.query->'contract' IS DISTINCT FROM '1'
    OR NEW.query->'direction' IS DISTINCT FROM '"asc"'
    OR NOT coalesce(b1_instant(NEW.query->>'after') < b1_instant(NEW.query->>'until'), false)
    OR jsonb_typeof(NEW.query->'pageSize') IS DISTINCT FROM 'number'
    OR coalesce(NEW.query->>'pageSize', '') !~ '^([1-9][0-9]?|100)$'
    OR (NEW.query ? 'orderId' AND (jsonb_typeof(NEW.query->'orderId') <> 'string'
        OR NEW.query->>'orderId' !~ '^[A-Za-z0-9_-]{1,128}$'))
    OR (NEW.query ? 'activityTypes' AND (jsonb_typeof(NEW.query->'activityTypes') <> 'array'
        OR jsonb_array_length(NEW.query->'activityTypes') NOT BETWEEN 1 AND 100
        OR EXISTS (SELECT FROM jsonb_array_elements(NEW.query->'activityTypes') item
          WHERE jsonb_typeof(item) <> 'string' OR item #>> '{}' !~ '^[A-Z][A-Z0-9_]{0,39}$'))) THEN
    RAISE EXCEPTION 'Invalid B1 acquisition scope';
  END IF;
  IF NEW."predecessorId" IS NOT NULL AND NOT EXISTS (
    SELECT FROM "BrokerEvidenceAttempt" a JOIN "BrokerEvidenceTerminal" t ON t."attemptId" = a.id
    WHERE a.id = NEW."predecessorId" AND a."accountId" = NEW."accountId"
      AND a."brokerAccountId" = NEW."brokerAccountId" AND a.environment = NEW.environment
      AND a.namespace = NEW.namespace AND (a.query - ARRAY['after', 'until', 'activityTypes']) =
          (NEW.query - ARRAY['after', 'until', 'activityTypes'])
      AND b1_query_instant(a.query->>'after') = b1_query_instant(NEW.query->>'after')
      AND b1_query_instant(a.query->>'until') = b1_query_instant(NEW.query->>'until')
      AND ARRAY(SELECT DISTINCT item FROM jsonb_array_elements_text(a.query->'activityTypes') item ORDER BY item) =
          ARRAY(SELECT DISTINCT item FROM jsonb_array_elements_text(NEW.query->'activityTypes') item ORDER BY item)
  ) THEN RAISE EXCEPTION 'Invalid B1 predecessor'; END IF;
  NEW."startedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION b1_guard_traversal() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE a "BrokerEvidenceAttempt"; p "BrokerEvidencePage"; final_token text; stalled boolean; inconsistent boolean;
BEGIN
  SELECT * INTO STRICT a FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId";
  PERFORM FROM "TradingAccount" WHERE id = a."accountId" FOR KEY SHARE;
  SELECT * INTO STRICT a FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId" FOR UPDATE;
  IF EXISTS (SELECT FROM "BrokerEvidenceTerminal" WHERE "attemptId" = a.id) THEN
    RAISE EXCEPTION 'B1 acquisition is terminal';
  END IF;
  SELECT * INTO p FROM "BrokerEvidencePage" WHERE "attemptId" = a.id ORDER BY sequence DESC LIMIT 1;
  IF TG_TABLE_NAME = 'BrokerEvidenceTerminal' THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'B1 terminal publication requires READ COMMITTED';
    END IF;
    stalled := EXISTS (SELECT FROM "BrokerEvidencePage" prior WHERE prior."attemptId" = a.id
      AND prior.sequence < p.sequence AND prior.next = p.next);
    IF (NEW.outcome = 'TRAVERSAL_EXHAUSTED' AND
      (p.sequence IS NULL OR p.rejected OR p."factIds" IS NULL OR cardinality(p."factIds") <> 0))
      OR (NEW.outcome IN ('CURSOR_STALLED', 'INCONSISTENT') AND p.rejected IS DISTINCT FROM true)
      OR (NEW.outcome = 'CURSOR_STALLED' AND NOT stalled)
      OR (NEW.outcome = 'INCONSISTENT' AND stalled)
      OR (NEW.outcome = 'PAGE_CAP' AND (p.rejected IS DISTINCT FROM false OR p.next IS NULL))
      OR (NEW.outcome = 'MALFORMED' AND (NEW."responseHash" IS NULL OR NEW."responseHash" !~ '^[0-9a-f]{64}$'))
      OR (NEW.outcome <> 'MALFORMED' AND NEW."responseHash" IS NOT NULL) THEN
      RAISE EXCEPTION 'Invalid B1 terminal cause';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || a."accountId", 0));
    NEW."endedAt" := clock_timestamp() AT TIME ZONE 'UTC';
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT FROM "TradingAccount" WHERE id = a."accountId" AND broker = 'ALPACA'
    AND environment = a.environment AND "brokerAccountId" = a."brokerAccountId") THEN
    RAISE EXCEPTION 'B1 acquisition broker identity changed';
  END IF;
  IF NEW."factIds" IS NULL OR NEW.metadata IS NOT NULL
    OR NEW.sequence <> coalesce(p.sequence, 0) + 1 OR NEW.requested IS DISTINCT FROM p.next
    OR (p.sequence IS NOT NULL AND (p.next IS NULL OR p.rejected))
    OR NEW."requestedAt" > NEW."receivedAt"
    OR NEW."responseHash" !~ '^[0-9a-f]{64}$'
    OR cardinality(NEW."factIds") > (a.query->>'pageSize')::int THEN
    RAISE EXCEPTION 'Invalid B1 page lineage';
  END IF;
  IF EXISTS (SELECT FROM unnest(NEW."factIds") AS f(id)
    LEFT JOIN "BrokerEvidenceFact" v ON v.id = f.id AND v."accountId" = a."accountId"
      AND v."brokerAccountId" = a."brokerAccountId" AND v.namespace = a.namespace AND v.environment = a.environment
    WHERE v.id IS NULL) THEN RAISE EXCEPTION 'B1 fact outside acquisition scope'; END IF;
  SELECT EXISTS (
    SELECT FROM "BrokerEvidenceFact" v WHERE v.id = ANY(NEW."factIds") AND (
      (a.query ? 'orderId' AND v.facts->>'order_id' IS DISTINCT FROM a.query->>'orderId')
      OR (a.query ? 'activityTypes' AND NOT coalesce((a.query->'activityTypes') ? (v.facts->>'activity_type'), false))
      OR EXISTS (SELECT FROM "BrokerEvidenceFact" prior WHERE prior."activityId" = v."activityId"
        AND (prior.id = ANY(NEW."factIds") OR EXISTS (
          SELECT FROM "BrokerEvidencePageFact" link WHERE link."attemptId" = a.id AND link."factId" = prior.id))
        AND b1_normalized_fact(prior.facts) IS DISTINCT FROM b1_normalized_fact(v.facts))
    )
  ) INTO inconsistent;
  SELECT "activityId" INTO final_token FROM "BrokerEvidenceFact" WHERE id = NEW."factIds"[cardinality(NEW."factIds")];
  stalled := EXISTS (SELECT FROM "BrokerEvidencePage" WHERE "attemptId" = a.id AND next = NEW.next);
  IF NEW.next IS DISTINCT FROM final_token OR NEW.next = '' OR NEW.rejected IS DISTINCT FROM (stalled OR inconsistent) THEN
    RAISE EXCEPTION 'Invalid B1 cursor or rejection evidence';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'B1 page publication requires READ COMMITTED';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || a."accountId", 0));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION b1_record_page_facts() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE account_id integer;
BEGIN
  IF TG_TABLE_NAME = 'BrokerEvidencePageFact' THEN
    IF pg_trigger_depth() <> 2 OR NOT EXISTS (
      SELECT FROM "BrokerEvidencePage" p WHERE p."attemptId" = NEW."attemptId"
        AND p.sequence = NEW.sequence AND p."factIds"[NEW.ordinal] = NEW."factId"
    ) THEN RAISE EXCEPTION 'B1 page fact must originate from its page'; END IF;
  ELSE
    INSERT INTO "BrokerEvidencePageFact"
    SELECT NEW."attemptId", NEW.sequence, f.ordinal, f.id FROM unnest(NEW."factIds") WITH ORDINALITY f(id, ordinal);
    IF NEW.rejected OR EXISTS (
      SELECT FROM "BrokerEvidenceFact" f
      JOIN "BrokerEvidenceAttempt" current_attempt ON current_attempt.id = NEW."attemptId"
      WHERE f.id = ANY(NEW."factIds") AND f.xmin <> pg_current_xact_id()::xid
        AND b1_query_instant(b1_normalized_fact(f.facts)->>'created_at') IS NULL
        AND NOT EXISTS (
          SELECT FROM "BrokerEvidencePageFact" link
          JOIN "BrokerEvidencePage" prior_page ON prior_page."attemptId" = link."attemptId"
            AND prior_page.sequence = link.sequence
          JOIN "BrokerEvidenceAttempt" prior ON prior.id = link."attemptId"
          WHERE link."factId" = f.id AND NOT prior_page.rejected
            AND (link."attemptId", link.sequence) <> (NEW."attemptId", NEW.sequence)
            AND b1_query_instant(prior.query->>'after') >= b1_query_instant(current_attempt.query->>'after')
            AND b1_query_instant(prior.query->>'until') <= b1_query_instant(current_attempt.query->>'until')
        )
    ) THEN
      SELECT "accountId" INTO STRICT account_id FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId";
      PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || account_id, 0));
      INSERT INTO "BrokerEvidenceGeneration" ("accountId", version, reason, evidence, "attemptId")
      SELECT account_id, 1 + coalesce(max(version), 0), CASE WHEN NEW.rejected THEN 'PAGE_REJECTED' ELSE 'PAGE_SCOPE_OBSERVED' END,
        jsonb_build_object('sequence', NEW.sequence), NEW."attemptId"
      FROM "BrokerEvidenceGeneration" WHERE "accountId" = account_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION b1_guard_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  IF pg_trigger_depth() <> 2 OR NOT (
    (NEW.reason = 'FACT_VERSION_ADDED' AND NEW."attemptId" IS NULL AND EXISTS (
      SELECT FROM "BrokerEvidenceFact" f WHERE f.id = NEW."factId" AND f."accountId" = NEW."accountId"
        AND NEW.evidence = jsonb_build_object('factId', f.id::text)))
    OR (NEW.reason IN ('PAGE_REJECTED', 'PAGE_SCOPE_OBSERVED') AND NEW."factId" IS NULL AND EXISTS (
      SELECT FROM "BrokerEvidencePage" p JOIN "BrokerEvidenceAttempt" a ON a.id = p."attemptId"
      WHERE a.id = NEW."attemptId" AND a."accountId" = NEW."accountId" AND ((NEW.reason = 'PAGE_REJECTED' AND p.rejected)
        OR (NEW.reason = 'PAGE_SCOPE_OBSERVED' AND NOT p.rejected AND EXISTS (
          SELECT FROM "BrokerEvidenceFact" f WHERE f.id = ANY(p."factIds")
            AND b1_query_instant(b1_normalized_fact(f.facts)->>'created_at') IS NULL)))
        AND NEW.evidence = jsonb_build_object('sequence', p.sequence)))
    OR (NEW."factId" IS NULL AND EXISTS (
      SELECT FROM "BrokerEvidenceTerminal" t JOIN "BrokerEvidenceAttempt" a ON a.id = t."attemptId"
      WHERE a.id = NEW."attemptId" AND a."accountId" = NEW."accountId"
        AND ((t.outcome <> 'TRAVERSAL_EXHAUSTED' AND NEW.reason = t.outcome::text AND NEW.evidence = '{}')
          OR (t.outcome = 'TRAVERSAL_EXHAUSTED' AND NEW.reason = 'ACTIVITY_DISAPPEARED'
            AND jsonb_typeof(NEW.evidence->'disappeared') = 'array' AND jsonb_array_length(NEW.evidence->'disappeared') > 0))
    ))
  ) THEN RAISE EXCEPTION 'Invalid B1 generation cause'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || NEW."accountId", 0));
  IF NEW.version <> 1 + coalesce((SELECT max(version) FROM "BrokerEvidenceGeneration" WHERE "accountId" = NEW."accountId"), 0) THEN
    RAISE EXCEPTION 'Invalid B1 evidence generation';
  END IF;
  NEW.at := clock_timestamp() AT TIME ZONE 'UTC';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION b1_terminal_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE a "BrokerEvidenceAttempt"; missing jsonb; activity_ids jsonb; cause text;
BEGIN
  SELECT * INTO STRICT a FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId";
  -- The BEFORE trigger took the account generation lock after the account and attempt locks.
  IF NEW.outcome = 'TRAVERSAL_EXHAUSTED' THEN
    IF a.query ? 'orderId' THEN RETURN NEW; END IF;
    SELECT jsonb_agg(jsonb_build_object(
      'activityId', f."activityId", 'factId', f.id::text, 'factDigest', f.digest,
      'factObservedAt', f."observedAt", 'observationOrder', 'FACT_DURABLE_BEFORE_COMPARISON',
      'sourceAttemptIds', provenance.attempts, 'coverageBasis',
      CASE WHEN normalized.creation IS NOT NULL THEN 'PROVIDER_CREATED_AT' ELSE 'CONTAINED_SOURCE_QUERY' END
    ) ORDER BY f.id), jsonb_agg(DISTINCT f."activityId" ORDER BY f."activityId")
      INTO missing, activity_ids
    FROM "BrokerEvidenceFact" f
    CROSS JOIN LATERAL (
      SELECT b1_query_instant(b1_normalized_fact(f.facts)->>'created_at') AS creation
    ) normalized
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(DISTINCT prior.id ORDER BY prior.id), '[]') AS attempts,
        coalesce(bool_or(NOT page.rejected AND
          b1_query_instant(prior.query->>'after') >= b1_query_instant(a.query->>'after') AND
          b1_query_instant(prior.query->>'until') <= b1_query_instant(a.query->>'until')), false) AS contained
      FROM "BrokerEvidencePageFact" link
      JOIN "BrokerEvidencePage" page ON page."attemptId" = link."attemptId" AND page.sequence = link.sequence
      JOIN "BrokerEvidenceAttempt" prior ON prior.id = link."attemptId"
      WHERE link."factId" = f.id AND prior.id <> a.id
    ) provenance
    WHERE f."accountId" = a."accountId" AND f."brokerAccountId" = a."brokerAccountId"
      AND f.environment = a.environment AND f.namespace = a.namespace
      AND (NOT a.query ? 'activityTypes' OR (a.query->'activityTypes') ? (b1_normalized_fact(f.facts)->>'activity_type'))
      AND CASE WHEN normalized.creation IS NULL THEN provenance.contained
        ELSE normalized.creation > b1_query_instant(a.query->>'after')
          AND normalized.creation < b1_query_instant(a.query->>'until') END
      AND NOT EXISTS (
        SELECT FROM "BrokerEvidencePageFact" current_link JOIN "BrokerEvidenceFact" current_fact ON current_fact.id = current_link."factId"
        WHERE current_link."attemptId" = a.id AND current_fact."activityId" = f."activityId"
      );
    IF missing IS NULL THEN RETURN NEW; END IF;
    cause := 'ACTIVITY_DISAPPEARED';
  ELSE
    cause := NEW.outcome::text;
  END IF;
  INSERT INTO "BrokerEvidenceGeneration" ("accountId", version, reason, evidence, "attemptId")
  SELECT a."accountId", 1 + coalesce(max(version), 0), cause,
    CASE WHEN missing IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
      'disappeared', activity_ids, 'factVersions', missing, 'comparisonQuery', a.query,
      'reason', 'PRIOR_OBSERVATION_ABSENT_FROM_EXHAUSTED_QUERY'
    ) END, a.id
  FROM "BrokerEvidenceGeneration" WHERE "accountId" = a."accountId";
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION b1_guard_diagnostic() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE d "PositionQuantityDiagnostic"; p "TrackedPosition"; a "BrokerEvidenceAttempt";
  prior "PositionQuantityObservation"; account "TradingAccount"; terminal "BrokerEvidenceTerminal";
  attribution jsonb; has_buy boolean; expected_buy boolean; scan_complete boolean; bad_activity boolean; mismatch boolean; net numeric;
  conflict boolean; versions boolean; disappearance boolean; inconsistency boolean; rejected_page boolean; historical_activity boolean;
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

  applicable := coalesce(NOT a.query ?| ARRAY['orderId', 'activityTypes']
    AND b1_instant(a.query->>'after') <= p."openedAt" AT TIME ZONE 'UTC'
    AND b1_instant(a.query->>'until') >= greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")) AT TIME ZONE 'UTC'
    AND terminal."endedAt" >= greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")), false);
  superseded := b1_newer_covering_attempt(a.id, p."openedAt", greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt")));
  predecessor_proven := EXISTS (
    SELECT FROM "BrokerEvidenceTerminal" t JOIN "BrokerEvidencePage" page ON page."attemptId" = t."attemptId"
    WHERE t."attemptId" = a."predecessorId" AND t.outcome = 'TRAVERSAL_EXHAUSTED'
      AND NOT page.rejected AND cardinality(page."factIds") = 0
  );
  scan_complete := terminal.outcome = 'TRAVERSAL_EXHAUSTED' AND applicable AND NOT superseded
    AND EXISTS (SELECT FROM "BrokerEvidencePage" page WHERE page."attemptId" = a.id
      AND NOT page.rejected AND cardinality(page."factIds") = 0);
  incomplete := NOT scan_complete OR NOT predecessor_proven;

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
    SELECT DISTINCT b1_normalized_fact(f.facts) AS fact
    FROM "BrokerEvidencePageFact" link JOIN "BrokerEvidenceFact" f ON f.id = link."factId"
    WHERE link."attemptId" = a.id
  ), assessed AS (
    SELECT fact, (SELECT count(*) FROM jsonb_array_elements(attribution->'orders') AS o
      WHERE fact->>'symbol' = upper(p.symbol) AND o->>'orderId' = fact->>'order_id' AND o->>'side' = fact->>'side'
        AND (fact->>'side' = 'sell' OR (attribution #>> '{claim,status}' = 'POSITION_OPEN'
          AND o->>'intentId' = attribution #>> '{claim,intentId}'))) AS matches
    FROM scoped WHERE b1_relevant_symbol(fact->>'symbol', p.symbol)
  ), orders AS (
    SELECT fact->>'order_id' AS order_id, fact->>'side' AS side,
      sum((fact->>'qty')::numeric) AS qty, max((fact->>'cum_qty')::numeric) AS cumulative,
      bool_or((fact->>'cum_qty')::numeric < (fact->>'qty')::numeric) AS invalid_cumulative
    FROM assessed WHERE fact->>'activity_type' = 'FILL' AND matches = 1
    GROUP BY fact->>'order_id', fact->>'side'
  )
  SELECT coalesce(bool_or(side = 'buy'), false), coalesce(sum(CASE WHEN side = 'buy' THEN qty ELSE -qty END), 0),
    coalesce(bool_or(invalid_cumulative OR cumulative <> qty), false)
      OR EXISTS (SELECT FROM assessed WHERE fact IS NULL OR fact->>'activity_type' <> 'FILL' OR matches <> 1)
  INTO has_buy, net, bad_activity FROM orders;

  conflict := versions OR disappearance OR inconsistency OR rejected_page OR bad_activity OR historical_activity;
  IF jsonb_typeof(p."rawPositionJson"->'qty') = 'string'
    AND p."rawPositionJson"->>'qty' ~ '^-?[0-9]{1,20}(\.[0-9]{1,18})?$' THEN
    aggregate := (p."rawPositionJson"->>'qty')::numeric;
  END IF;
  expected_buy := attribution #>> '{claim,status}' IS NOT DISTINCT FROM 'POSITION_OPEN'
    AND (SELECT count(*) FROM jsonb_array_elements(attribution->'orders') o
      WHERE o->>'side' = 'buy' AND o->>'intentId' = attribution #>> '{claim,intentId}') = 1;
  mismatch := aggregate IS NOT NULL AND (
    (NOT incomplete AND has_buy AND net <> aggregate)
    OR (scan_complete AND expected_buy AND NOT has_buy AND aggregate > 0)
  );
  NEW.state := CASE WHEN p.status = 'closed' THEN 'CLOSED'::"QuantityDiagnosticState"
    WHEN conflict OR mismatch OR prior.state = 'HELD' THEN 'HELD'::"QuantityDiagnosticState"
    ELSE 'UNVERIFIED'::"QuantityDiagnosticState" END;
  NEW.reason := CASE WHEN NEW.state = 'CLOSED' THEN 'POSITION_CLOSED'
    WHEN conflict THEN 'MIXED_OR_UNSUPPORTED_ACTIVITY'
    WHEN mismatch THEN 'OBSERVED_QUANTITY_MISMATCH'
    WHEN prior.state = 'HELD' THEN 'PRIOR_DISCREPANCY_HELD'
    WHEN incomplete THEN 'INCOMPLETE_ACQUISITION'
    WHEN aggregate IS NULL THEN 'BROKER_AGGREGATE_UNAVAILABLE'
    WHEN NOT has_buy THEN 'OPENING_ENTRY_EVIDENCE_UNESTABLISHED'
    ELSE 'PROVIDER_COMPLETENESS_UNPROVEN' END;
  NEW.aggregate := aggregate;
  NEW.attributable := CASE WHEN NOT incomplete AND has_buy AND NOT conflict AND abs(net) < 1e20 THEN net END;
  NEW.evidence := jsonb_build_object('attemptId', a.id, 'attribution', attribution,
    'outcome', terminal.outcome, 'applicable', applicable, 'predecessorCompared', predecessor_proven, 'superseded', superseded,
    'conflict', conflict, 'mismatch', mismatch, 'incomplete', incomplete,
    'coveringScanComplete', scan_complete, 'expectedOpeningBuy', expected_buy, 'openingBuyObserved', has_buy,
    'factContradiction', versions, 'disappearance', disappearance, 'inconsistency', inconsistency,
    'historicalActivity', historical_activity, 'rejectedPage', rejected_page);
  NEW."contractVersion" := 3;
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

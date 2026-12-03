BEGIN;

-- Preserve historical rows and reject an upgrade with orphaned parent identities.
ALTER TABLE "TrackedPosition" ADD CONSTRAINT "TrackedPosition_b1_episode_key" UNIQUE
  (id, "tradingAccountId", "securityId", "openedAt", broker);
-- KEY SHARE pins the configured broker identity without blocking ordinary account updates.
CREATE UNIQUE INDEX "TradingAccount_b1_broker_identity_key"
  ON "TradingAccount"(id, broker, environment, "brokerAccountId");
ALTER TABLE "PositionQuantityDiagnostic" ADD COLUMN broker text NOT NULL DEFAULT 'alpaca';
ALTER TABLE "PositionQuantityObservation" ADD COLUMN "contractVersion" integer NOT NULL DEFAULT 1;
ALTER TABLE "BrokerEvidenceTerminal" ADD COLUMN "responseHash" text;
ALTER TABLE "BrokerEvidenceGeneration" ADD COLUMN "factId" bigint;
CREATE UNIQUE INDEX "BrokerEvidenceGeneration_factId_key" ON "BrokerEvidenceGeneration"("factId");

ALTER TABLE "BrokerEvidenceAttempt" ADD CONSTRAINT "BrokerEvidenceAttempt_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidenceAttempt" ADD CONSTRAINT "BrokerEvidenceAttempt_predecessorId_fkey"
  FOREIGN KEY ("predecessorId") REFERENCES "BrokerEvidenceTerminal"("attemptId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidencePage" ADD CONSTRAINT "BrokerEvidencePage_attemptId_fkey"
  FOREIGN KEY ("attemptId") REFERENCES "BrokerEvidenceAttempt"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidenceTerminal" ADD CONSTRAINT "BrokerEvidenceTerminal_attemptId_fkey"
  FOREIGN KEY ("attemptId") REFERENCES "BrokerEvidenceAttempt"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidenceFact" ADD CONSTRAINT "BrokerEvidenceFact_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidenceGeneration" ADD CONSTRAINT "BrokerEvidenceGeneration_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidenceGeneration" ADD CONSTRAINT "BrokerEvidenceGeneration_attemptId_fkey"
  FOREIGN KEY ("attemptId") REFERENCES "BrokerEvidenceAttempt"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "BrokerEvidenceGeneration" ADD CONSTRAINT "BrokerEvidenceGeneration_factId_fkey"
  FOREIGN KEY ("factId") REFERENCES "BrokerEvidenceFact"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PositionQuantityDiagnostic" ADD CONSTRAINT "PositionQuantityDiagnostic_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PositionQuantityDiagnostic" ADD CONSTRAINT "PositionQuantityDiagnostic_securityId_fkey"
  FOREIGN KEY ("securityId") REFERENCES "Security"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PositionQuantityObservation" ADD CONSTRAINT "PositionQuantityObservation_attemptId_fkey"
  FOREIGN KEY ("attemptId") REFERENCES "BrokerEvidenceAttempt"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PositionQuantityObservation" ADD CONSTRAINT "PositionQuantityObservation_positionId_fkey"
  FOREIGN KEY ("positionId") REFERENCES "PositionQuantityDiagnostic"("positionId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PositionQuantityDiagnostic" ADD CONSTRAINT "PositionQuantityDiagnostic_episode_fkey"
  FOREIGN KEY ("positionId", "accountId", "securityId", "openedAt", broker)
  REFERENCES "TrackedPosition"(id, "tradingAccountId", "securityId", "openedAt", broker) ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "BrokerEvidencePageFact" (
  "attemptId" uuid NOT NULL,
  sequence integer NOT NULL,
  ordinal integer NOT NULL,
  "factId" bigint NOT NULL,
  CONSTRAINT "BrokerEvidencePageFact_pkey" PRIMARY KEY ("attemptId", sequence, ordinal),
  CONSTRAINT "BrokerEvidencePageFact_attemptId_sequence_fkey" FOREIGN KEY ("attemptId", sequence)
    REFERENCES "BrokerEvidencePage"("attemptId", sequence) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "BrokerEvidencePageFact_factId_fkey" FOREIGN KEY ("factId")
    REFERENCES "BrokerEvidenceFact"(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "BrokerEvidencePageFact_factId_idx" ON "BrokerEvidencePageFact"("factId");
INSERT INTO "BrokerEvidencePageFact" SELECT p."attemptId", p.sequence, f.ordinal, f.id
FROM "BrokerEvidencePage" p CROSS JOIN LATERAL unnest(p."factIds") WITH ORDINALITY f(id, ordinal);

CREATE TRIGGER b1_immutable BEFORE UPDATE OR DELETE ON "BrokerEvidencePageFact" FOR EACH ROW EXECUTE FUNCTION b1_immutable();
CREATE TRIGGER b1_no_truncate BEFORE TRUNCATE ON "BrokerEvidencePageFact" FOR EACH STATEMENT EXECUTE FUNCTION b1_immutable();

CREATE FUNCTION b1_instant(value text) RETURNS timestamptz LANGUAGE sql STABLE
RETURN CASE WHEN value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-5][0-9])$'
  THEN value::timestamptz END;

CREATE FUNCTION b1_normalized_fact(value jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE
AS $$
DECLARE normalized jsonb := '{}'; field text; item text; instant timestamptz;
BEGIN
  IF jsonb_typeof(value) <> 'object' THEN RETURN NULL; END IF;
  FOR field, item IN SELECT key, value->>key FROM unnest(ARRAY[
    'id', 'activity_type', 'activity_sub_type', 'order_id', 'side', 'symbol', 'cusip',
    'asset_id', 'execution_id', 'status', 'settle_date', 'qty', 'cum_qty', 'leaves_qty',
    'transaction_time', 'created_at', 'date', 'type'
  ]) AS fields(key) WHERE value ? key LOOP
    IF jsonb_typeof(value->field) <> 'string' OR item = '' OR octet_length(item) > 512 THEN RETURN NULL; END IF;
    IF field IN ('qty', 'cum_qty', 'leaves_qty') THEN
      IF item !~ '^-?[0-9]{1,20}(\.[0-9]{1,18})?$' THEN RETURN NULL; END IF;
      item := trim_scale(item::numeric)::text;
    ELSIF field IN ('transaction_time', 'created_at') OR (field = 'date' AND item LIKE '%T%') THEN
      instant := b1_instant(regexp_replace(item, '\.[0-9]+', ''));
      IF instant IS NULL OR b1_instant(item) IS NULL THEN RETURN NULL; END IF;
      item := to_char(instant AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
        || coalesce('.' || nullif(rtrim(substring(item from '\.([0-9]+)'), '0'), ''), '') || 'Z';
    ELSIF field IN ('activity_type', 'activity_sub_type', 'symbol') THEN
      item := upper(item);
    ELSIF field = 'side' THEN
      item := lower(item);
    END IF;
    normalized := normalized || jsonb_build_object(field, item);
  END LOOP;
  IF normalized->>'id' IS NULL OR coalesce(normalized->>'activity_type', '') !~ '^[A-Z][A-Z0-9_]{0,39}$'
    OR (normalized ? 'side' AND normalized->>'side' NOT IN ('buy', 'sell'))
    OR (normalized->>'activity_type' = 'FILL' AND (
      NOT normalized ?& ARRAY['order_id', 'side', 'symbol', 'qty', 'transaction_time']
      OR (normalized->>'qty')::numeric <= 0
    )) THEN RETURN NULL; END IF;
  RETURN normalized;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END;
$$;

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
      AND a.namespace = NEW.namespace AND a.query = NEW.query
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
  RETURN NEW;
END;
$$;

CREATE FUNCTION b1_record_page_facts() RETURNS trigger LANGUAGE plpgsql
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
    IF NEW.rejected THEN
      SELECT "accountId" INTO STRICT account_id FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId";
      PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || account_id, 0));
      INSERT INTO "BrokerEvidenceGeneration" ("accountId", version, reason, evidence, "attemptId")
      SELECT account_id, 1 + coalesce(max(version), 0), 'PAGE_REJECTED',
        jsonb_build_object('sequence', NEW.sequence), NEW."attemptId"
      FROM "BrokerEvidenceGeneration" WHERE "accountId" = account_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_page_facts AFTER INSERT ON "BrokerEvidencePage" FOR EACH ROW EXECUTE FUNCTION b1_record_page_facts();
CREATE TRIGGER b1_page_fact BEFORE INSERT ON "BrokerEvidencePageFact" FOR EACH ROW EXECUTE FUNCTION b1_record_page_facts();

CREATE FUNCTION b1_normalize_new_fact() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM FROM "TradingAccount" WHERE id = NEW."accountId" AND broker = 'ALPACA'
    AND environment = NEW.environment AND "brokerAccountId" = NEW."brokerAccountId" FOR KEY SHARE;
  IF NOT FOUND OR NEW.namespace <> 'ALPACA_TRADING' THEN RAISE EXCEPTION 'Invalid B1 fact scope'; END IF;
  NEW.facts := b1_normalized_fact(NEW.facts);
  IF NEW.facts IS NULL OR NEW.facts->>'id' IS DISTINCT FROM NEW."activityId" THEN
    RAISE EXCEPTION 'Invalid B1 normalized fact';
  END IF;
  NEW.digest := encode(sha256(convert_to(NEW.facts::text, 'UTF8')), 'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || NEW."accountId", 0));
  IF EXISTS (SELECT FROM "BrokerEvidenceFact" f WHERE f."accountId" = NEW."accountId"
    AND f."brokerAccountId" = NEW."brokerAccountId" AND f.namespace = NEW.namespace AND f.environment = NEW.environment
    AND f."activityId" = NEW."activityId" AND f.digest <> NEW.digest AND b1_normalized_fact(f.facts) = NEW.facts) THEN
    RAISE EXCEPTION 'B1 normalized fact already has an immutable historical version';
  END IF;
  NEW."observedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_fact_normalize BEFORE INSERT ON "BrokerEvidenceFact" FOR EACH ROW EXECUTE FUNCTION b1_normalize_new_fact();

CREATE OR REPLACE FUNCTION b1_guard_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  IF pg_trigger_depth() <> 2 OR NOT (
    (NEW.reason = 'FACT_VERSION_ADDED' AND NEW."attemptId" IS NULL AND EXISTS (
      SELECT FROM "BrokerEvidenceFact" f WHERE f.id = NEW."factId" AND f."accountId" = NEW."accountId"
        AND NEW.evidence = jsonb_build_object('factId', f.id::text)))
    OR (NEW.reason = 'PAGE_REJECTED' AND NEW."factId" IS NULL AND EXISTS (
      SELECT FROM "BrokerEvidencePage" p JOIN "BrokerEvidenceAttempt" a ON a.id = p."attemptId"
      WHERE a.id = NEW."attemptId" AND a."accountId" = NEW."accountId" AND p.rejected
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

CREATE OR REPLACE FUNCTION b1_fact_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || NEW."accountId", 0));
  INSERT INTO "BrokerEvidenceGeneration" ("accountId", version, reason, evidence, "factId")
  SELECT NEW."accountId", 1 + coalesce(max(version), 0), 'FACT_VERSION_ADDED', jsonb_build_object('factId', NEW.id::text), NEW.id
  FROM "BrokerEvidenceGeneration" WHERE "accountId" = NEW."accountId";
  RETURN NEW;
END;
$$;

CREATE FUNCTION b1_terminal_generation() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE a "BrokerEvidenceAttempt"; missing jsonb; cause text;
BEGIN
  SELECT * INTO STRICT a FROM "BrokerEvidenceAttempt" WHERE id = NEW."attemptId";
  PERFORM pg_advisory_xact_lock(hashtextextended('b1-evidence:' || a."accountId", 0));
  IF NEW.outcome = 'TRAVERSAL_EXHAUSTED' THEN
    -- Compare older completed scans automatically. Only infer disappearance within comparable filters
    -- and time coverage. A late older result cannot clear existing discrepancy events.
    SELECT jsonb_agg(DISTINCT f."activityId" ORDER BY f."activityId") INTO missing
    FROM "BrokerEvidenceAttempt" prior JOIN "BrokerEvidenceTerminal" terminal ON terminal."attemptId" = prior.id
    JOIN "BrokerEvidencePageFact" link ON link."attemptId" = prior.id
    JOIN "BrokerEvidenceFact" f ON f.id = link."factId"
    WHERE prior."accountId" = a."accountId" AND prior."brokerAccountId" = a."brokerAccountId"
      AND prior.environment = a.environment AND prior.namespace = a.namespace
      AND (prior."startedAt", prior.id) < (a."startedAt", a.id)
      AND terminal.outcome = 'TRAVERSAL_EXHAUSTED'
      AND (prior.query - ARRAY['after', 'until', 'pageSize']) = (a.query - ARRAY['after', 'until', 'pageSize'])
      AND ((prior.query->>'after' = a.query->>'after' AND prior.query->>'until' = a.query->>'until')
        OR b1_instant(f.facts->>'transaction_time') BETWEEN b1_instant(a.query->>'after') AND b1_instant(a.query->>'until'))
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
    CASE WHEN missing IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('disappeared', missing) END, a.id
  FROM "BrokerEvidenceGeneration" WHERE "accountId" = a."accountId";
  RETURN NEW;
END;
$$;
CREATE TRIGGER b1_terminal_generation AFTER INSERT ON "BrokerEvidenceTerminal" FOR EACH ROW EXECUTE FUNCTION b1_terminal_generation();

CREATE FUNCTION b1_attribution(account_id integer, position_id integer, security_id integer, position_symbol text)
RETURNS jsonb LANGUAGE sql STABLE
AS $$
  SELECT jsonb_build_object(
    'symbol', position_symbol,
    'claim', (SELECT jsonb_build_object('id', c.id, 'intentId', c."orderIntentId", 'status', c.status)
      FROM "EntryExposureClaim" c WHERE c."trackedPositionId" = position_id
        AND c."tradingAccountId" = account_id AND c."securityId" = security_id),
    'orders', coalesce((SELECT jsonb_agg(jsonb_build_object('id', o.id, 'orderId', o."brokerOrderId",
      'intentId', i.id, 'clientOrderId', o."clientOrderId", 'side', o.side) ORDER BY o.id)
      FROM "BrokerOrder" o JOIN "OrderIntent" i ON i.id = o."orderIntentId"
      WHERE o."trackedPositionId" = position_id AND o."tradingAccountId" = account_id
        AND o."securityId" = security_id AND o.broker = 'alpaca' AND o.symbol = position_symbol
        AND i."trackedPositionId" = position_id AND i."tradingAccountId" = account_id
        AND i."externalSignalAccountCycleId" IS NULL AND i.symbol = position_symbol
        AND o.side = i.side AND o."clientOrderId" = i."clientOrderId"), '[]'));
$$;

CREATE FUNCTION b1_newer_covering_attempt(attempt_id uuid, opened_at timestamp, sampled_at timestamp)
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
      AND b1_instant(newer.query->>'after') <= opened_at AT TIME ZONE 'UTC'
      AND b1_instant(newer.query->>'until') >= sampled_at AT TIME ZONE 'UTC'
  );
$$;

CREATE FUNCTION b1_relevant_symbol(observed_symbol text, episode_symbol text)
RETURNS boolean LANGUAGE sql STABLE
AS $$
  SELECT observed_symbol IS NULL OR upper(observed_symbol) = upper(episode_symbol)
    OR NOT EXISTS (SELECT FROM "Security" WHERE symbol = upper(observed_symbol));
$$;

CREATE OR REPLACE FUNCTION b1_guard_diagnostic() RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE d "PositionQuantityDiagnostic"; p "TrackedPosition"; a "BrokerEvidenceAttempt";
  prior "PositionQuantityObservation"; account "TradingAccount"; terminal "BrokerEvidenceTerminal";
  attribution jsonb; has_buy boolean; bad_activity boolean; mismatch boolean; net numeric;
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
  incomplete := terminal.outcome <> 'TRAVERSAL_EXHAUSTED' OR NOT applicable OR NOT predecessor_proven OR superseded
    OR NOT EXISTS (SELECT FROM "BrokerEvidencePage" page WHERE page."attemptId" = a.id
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
  mismatch := NOT incomplete AND has_buy AND aggregate IS NOT NULL AND net <> aggregate;
  NEW.state := CASE WHEN p.status = 'closed' THEN 'CLOSED'::"QuantityDiagnosticState"
    WHEN conflict OR mismatch OR prior.state = 'HELD' THEN 'HELD'::"QuantityDiagnosticState"
    ELSE 'UNVERIFIED'::"QuantityDiagnosticState" END;
  NEW.reason := CASE WHEN NEW.state = 'CLOSED' THEN 'POSITION_CLOSED'
    WHEN conflict THEN 'MIXED_OR_UNSUPPORTED_ACTIVITY'
    WHEN mismatch THEN 'OBSERVED_QUANTITY_MISMATCH'
    WHEN prior.state = 'HELD' THEN 'PRIOR_DISCREPANCY_HELD'
    WHEN incomplete THEN 'INCOMPLETE_ACQUISITION'
    WHEN aggregate IS NULL THEN 'BROKER_AGGREGATE_UNAVAILABLE'
    ELSE 'PROVIDER_COMPLETENESS_UNPROVEN' END;
  NEW.aggregate := aggregate;
  NEW.attributable := CASE WHEN NOT incomplete AND has_buy AND NOT conflict AND abs(net) < 1e20 THEN net END;
  NEW.evidence := jsonb_build_object('attemptId', a.id, 'attribution', attribution,
    'outcome', terminal.outcome, 'applicable', applicable, 'predecessorCompared', predecessor_proven, 'superseded', superseded,
    'conflict', conflict, 'mismatch', mismatch, 'incomplete', incomplete,
    'factContradiction', versions, 'disappearance', disappearance, 'inconsistency', inconsistency,
    'historicalActivity', historical_activity, 'rejectedPage', rejected_page);
  NEW."contractVersion" := 2;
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

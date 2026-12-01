import { Prisma } from '@prisma/client';

import { prisma } from '../db/prisma.js';
import {
  ADAPTER_INVOCATION_STARTED_EVENT, blockReasonCarriesDeliveryUncertainty, DISPATCH_OUTCOME_EVENT_TYPES,
  NOT_SENT_EVIDENCE_EVENT, WORKER_CLAIMED_EVENT,
} from './entry-delivery-evidence.service.js';
import { SUBMITTED_ORDER_SYNC_INTENT_STATUSES } from './submitted-order-sync-selection.service.js';

const WITHDRAWAL = 'TRADINGVIEW_C3C_WITHDRAWAL';
const RELEASE_EVENT = 'RELEASED_NO_BROKER_EXPOSURE';
const ADAPTER_PROTOCOL = 'TRADINGVIEW_C3C_ADAPTER_INVOCATION_STARTED_V1';
const SWEEP_RELEASE = 'TERMINAL_INTENT_VERIFIED_NEVER_SUBMITTED';
const STALE_RELEASE = 'STALE_ADMISSION_NEVER_SUBMITTED';
const STALE_ADMISSION_BLOCK = 'STALE_ADMISSION_NEVER_DISPATCHED: the admission did not complete and its intent never became executable; it was not requeued and a new entry requires a new admission decision.';
const DEACTIVATION_RELEASE = 'ACCOUNT_DEACTIVATED_BEFORE_SUBMISSION';
const MISSING_LOCAL_BROKER_ORDER = 'SUBMITTED_ORDER_LOCAL_BROKER_ORDER_MISSING';

type DiagnosticEvent = { eventId: number; createdAt: string };
type DiagnosticCandidate = DiagnosticEvent & { attributable: boolean };

type Evidence = {
  observedAt: Date;
  sourceCycleId: number | null;
  accountCycleId: number;
  exposureClaimId: number | null;
  workerClaimId: number | null;
  tradingViewConsumptionId: number | null;
  marketPolicyConsumptionId: number | null;
  decisionId: number | null;
  permissionId: number | null;
  resolutionId: number | null;
  outcome: string | null;
  effectiveDeadlineAt: Date | null;
  expired: boolean | null;
  revoked: boolean;
  authorizationAuthorized: boolean;
  exitAccepted: boolean;
  originValid: boolean;
  workerValid: boolean;
  pairValid: boolean;
  permissionValid: boolean;
  resolutionValid: boolean;
  unexpectedBrokerEvidence: boolean;
  adapterCount: number;
  adapterMatches: boolean;
  otherDeliveryEvidence: boolean;
  notSentCount: number;
  releaseCount: number;
  withdrawalEventsMatch: boolean;
  released: boolean;
  unarmedLifecycle: boolean;
  armedLifecycle: boolean;
  withdrawnLifecycle: boolean;
  blockReason: string | null;
  prePairConflict: boolean;
  prePairReleasePending: boolean;
  prePairTerminal: boolean;
  recoveryRelease: 'C2_TERMINAL_SWEEP_RELEASE' | 'STALE_ADMISSION_RECOVERY_RELEASE'
    | 'STALE_ADMISSION_TERMINAL_SWEEP_RELEASE' | 'ACCOUNT_DEACTIVATION_RELEASE' | null;
  staleReleasePending: boolean;
  diagnosticClaimValid: boolean;
  diagnosticCandidates: DiagnosticCandidate[];
};

function classify(e: Evidence) {
  if (!e.originValid) return ['INCONSISTENT_EVIDENCE', 'ORIGIN_GRAPH_MISMATCH'] as const;
  if (!e.workerValid) return ['INCONSISTENT_EVIDENCE', 'WORKER_CLAIM_MISMATCH'] as const;
  if (!e.pairValid) return ['INCONSISTENT_EVIDENCE', 'AUTHORIZATION_PAIR_MISMATCH'] as const;
  if (!e.permissionValid || !e.resolutionValid) return ['INCONSISTENT_EVIDENCE', 'SEND_PROTOCOL_IDENTITY_MISMATCH'] as const;
  if (e.unexpectedBrokerEvidence) return ['INCONSISTENT_EVIDENCE', 'UNEXPECTED_BROKER_ATTRIBUTION'] as const;

  if (e.outcome === 'CONSUMED') {
    return e.adapterCount === 1 && e.adapterMatches && e.armedLifecycle && !e.notSentCount && !e.releaseCount
      ? ['ARMED_POTENTIAL_DELIVERY', 'MATCHING_CONSUMPTION_AND_ADAPTER_MARKER'] as const
      : ['INCONSISTENT_EVIDENCE', 'CONSUMED_PROTOCOL_INCOMPLETE_OR_CONTRADICTORY'] as const;
  }
  if (e.outcome === 'WITHDRAWN_NEVER_SENT') {
    return e.withdrawnLifecycle && e.withdrawalEventsMatch && !e.adapterCount && !e.otherDeliveryEvidence
      ? ['DEFINITIVELY_WITHDRAWN', 'MATCHING_ATOMIC_WITHDRAWAL_EVIDENCE'] as const
      : ['INCONSISTENT_EVIDENCE', 'WITHDRAWAL_PROTOCOL_INCOMPLETE_OR_CONTRADICTORY'] as const;
  }
  if (e.resolutionId != null || e.adapterCount || e.otherDeliveryEvidence) {
    return ['INCONSISTENT_EVIDENCE', 'UNEXPECTED_DISPATCH_EVIDENCE'] as const;
  }
  if (!e.tradingViewConsumptionId) {
    if (e.prePairConflict || blockReasonCarriesDeliveryUncertainty(e.blockReason)) {
      return ['INCONSISTENT_EVIDENCE', 'PRE_PAIR_LIFECYCLE_MISMATCH'] as const;
    }
    if (e.prePairTerminal) {
      return ['TERMINAL_PRE_PAIR_NO_BROKER_EXPOSURE', 'MATCHING_C2_NOT_SENT_AND_RELEASE_EVIDENCE'] as const;
    }
    if (e.recoveryRelease) return ['TERMINAL_PRE_PAIR_RECOVERY_RELEASED', e.recoveryRelease] as const;
    if (e.prePairReleasePending) return ['UNRESOLVED', 'C2_EXPOSURE_RELEASE_PENDING'] as const;
    if (e.staleReleasePending) return ['UNRESOLVED', 'STALE_ADMISSION_EXPOSURE_RELEASE_PENDING'] as const;
    if (e.released || e.notSentCount || e.releaseCount) {
      return ['INCONSISTENT_EVIDENCE', 'C2_TERMINAL_EVIDENCE_INCOMPLETE_OR_CONTRADICTORY'] as const;
    }
    return ['UNRESOLVED', 'AUTHORIZATION_PAIR_NOT_ESTABLISHED'] as const;
  }
  if (!e.unarmedLifecycle || e.released || e.notSentCount || e.releaseCount) {
    return ['INCONSISTENT_EVIDENCE', 'UNARMED_LIFECYCLE_MISMATCH'] as const;
  }
  if (e.expired) {
    return e.permissionId
      ? ['EXPIRED_PERMISSION_WITHOUT_RESOLUTION', 'EFFECTIVE_DEADLINE_EXPIRED'] as const
      : ['EXPIRED_PAIR_WITHOUT_PERMISSION', 'EFFECTIVE_DEADLINE_EXPIRED'] as const;
  }
  if (e.revoked || e.exitAccepted) return ['UNRESOLVED', 'WITHDRAWAL_TRIGGER_OBSERVED'] as const;
  if (!e.authorizationAuthorized) return ['UNRESOLVED', 'FROZEN_AUTHORIZATION_NO_LONGER_AUTHORIZED'] as const;
  return ['ACTIVE_AUTHORIZATION', e.permissionId ? 'UNEXPIRED_PERMISSION' : 'UNEXPIRED_PAIR'] as const;
}

/**
 * Observes one marked PAPER entry by its exact account and intent. Owns a read-only transaction
 * so caller snapshots and connection isolation defaults cannot affect the evidence SELECT.
 * The SELECT compares deadlines at PostgreSQL precision. Results carry no dispatch authority.
 */
export async function classifyTradingViewEntryRecovery(
  tradingAccountId: number,
  orderIntentId: number,
) {
  const [e] = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return tx.$queryRaw<Evidence[]>(evidenceQuery(tradingAccountId, orderIntentId));
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  if (!e) return null;
  const [classification, reasonCode] = classify(e);
  const events: DiagnosticEvent[] = [];
  const unattributedEvents: DiagnosticEvent[] = [];
  for (const { eventId, createdAt, attributable } of e.diagnosticCandidates) {
    (attributable ? events : unattributedEvents).push({ eventId, createdAt });
  }
  const diagnosticState = events.length ? 'DIAGNOSTIC_OBSERVED'
    : !e.diagnosticClaimValid || unattributedEvents.length ? 'UNKNOWN' : 'NO_DIAGNOSTIC_OBSERVED';
  return {
    tradingAccountId, orderIntentId, classification, reasonCode, observedAt: e.observedAt,
    accountCycleId: e.accountCycleId, sourceCycleId: e.sourceCycleId, exposureClaimId: e.exposureClaimId,
    workerClaimId: e.workerClaimId, tradingViewConsumptionId: e.tradingViewConsumptionId,
    marketPolicyConsumptionId: e.marketPolicyConsumptionId, marketPolicyDecisionId: e.decisionId,
    permissionId: e.permissionId, resolutionId: e.resolutionId, resolutionOutcome: e.outcome,
    effectiveDeadlineAt: e.effectiveDeadlineAt,
    missingLocalBrokerOrder: { state: diagnosticState, events, unattributedEvents },
    withdrawalSignals: { deadlineExpired: e.expired === true, authorizationRevoked: e.revoked, exitAccepted: e.exitAccepted },
  };
}

function evidenceQuery(tradingAccountId: number, orderIntentId: number) {
  return Prisma.sql`
    SELECT statement_timestamp() AS "observedAt", o."sourceCycleId",
      diagnostic_claim.valid AS "diagnosticClaimValid", diagnostics.candidates AS "diagnosticCandidates",
      i."externalSignalAccountCycleId" AS "accountCycleId", c.id AS "exposureClaimId", w.id AS "workerClaimId",
      tv.id AS "tradingViewConsumptionId", mi.id AS "marketPolicyConsumptionId", d.id AS "decisionId",
      p.id AS "permissionId", r.id AS "resolutionId", r.outcome::text,
      deadline.at AS "effectiveDeadlineAt", statement_timestamp() >= deadline.at AS expired,
      COALESCE(a.status = 'REVOKED' AND a."revokedAt" IS NOT NULL, false) AS revoked,
      COALESCE(a.status = 'AUTHORIZED', false) AS "authorizationAuthorized",
      cycle_exit.accepted AS "exitAccepted",
      COALESCE(i.side = 'buy' AND i.source = 'tradingview'
        AND ac."entryOrderIntentId" = i.id AND s.event = 'ENTRY_LONG'
        AND routing."signalId" = s.id AND o."authorizationFingerprint" = a."authorizationFingerprint"
        AND ROW(i."tradingAccountId", i."tradingAccountSubscriptionId", i."subscriptionId", i."clientOrderId")
          IS NOT DISTINCT FROM ROW(ac."tradingAccountId", ac."tradingAccountSubscriptionId", ac."subscriptionId", o."clientOrderId")
        AND ROW(o."accountCycleId", o."sourceCycleId", o."entrySignalRouteId", o."rolloutGenerationId")
          IS NOT DISTINCT FROM ROW(ac.id, sc.id, ac."entrySignalRouteId", ac."entryRolloutGenerationId")
        AND ROW(s."externalSignalTradeCycleId", s."strategySignalBindingId", s."strategySignalRevisionId", sc."securityId")
          IS NOT DISTINCT FROM ROW(sc.id, sc."strategySignalBindingId", sc."strategySignalRevisionId", ac."securityId")
        AND ROW(a."tradingAccountId", a."tradingAccountSubscriptionId", a."subscriptionId", a."securityId",
            a."rolloutGenerationId", a."signalSourceId", a."strategySignalBindingId", a."strategySignalRevisionId")
          IS NOT DISTINCT FROM ROW(ac."tradingAccountId", ac."tradingAccountSubscriptionId", ac."subscriptionId", ac."securityId",
            o."rolloutGenerationId", s."signalSourceId", s."strategySignalBindingId", s."strategySignalRevisionId")
        AND ROW(c."tradingAccountId", c."securityId") IS NOT DISTINCT FROM ROW(i."tradingAccountId", ac."securityId")
        AND ROW(mio."tradingAccountId", mio."accountSubscriptionId", mio."subscriptionId", mio."securityId", mio.environment)
          IS NOT DISTINCT FROM ROW(i."tradingAccountId", ac."tradingAccountSubscriptionId", ac."subscriptionId", ac."securityId", ta.environment),
        false) AS "originValid",
      CASE WHEN w.id IS NULL THEN tv.id IS NULL AND i.status <> 'submitting' AND NOT events.worker_present
        ELSE ROW(w."executionObligationId", w."accountCycleId", w."rolloutGenerationId", w."clientOrderId")
          IS NOT DISTINCT FROM ROW(o.id, ac.id, o."rolloutGenerationId", i."clientOrderId") AND events.worker_matches
      END AS "workerValid",
      CASE WHEN tv.id IS NULL AND mi.id IS NULL THEN true
        ELSE COALESCE(tv.id IS NOT NULL AND mi.id IS NOT NULL AND w.id IS NOT NULL
          AND ROW(tv."executionObligationId", tv."workerClaimId", tv."marketPolicyDispatchConsumptionId",
              tv."rolloutGenerationId", tv."executionAuthorizationId", tv."dispatchStateVersion", tv."clientOrderId", tv."brokerPostOpportunityId")
            IS NOT DISTINCT FROM ROW(o.id, w.id, mi.id, o."rolloutGenerationId", a.id, w."dispatchStateVersion", i."clientOrderId", mi."brokerPostOpportunityId")
          AND ROW(d."orderIntentId", d."obligationId", d."tradingAccountId", d."accountSubscriptionId",
              d."subscriptionId", d."securityId", d.environment, d."clientOrderId", mi."clientOrderId")
            IS NOT DISTINCT FROM ROW(i.id, mio.id, i."tradingAccountId", ac."tradingAccountSubscriptionId",
              ac."subscriptionId", ac."securityId", ta.environment, i."clientOrderId", i."clientOrderId")
          AND d.outcome = 'ALLOWED' AND d."dispatchDisposition" = 'DISPATCH_AUTHORIZED'
          AND d."dispatchExpiresAt" > d."evaluatedAt" AND deadline.at > tv."authorizedAt", false)
      END AS "pairValid",
      (p.id IS NULL OR (deadline.at IS NOT NULL AND p."permittedAt" < deadline.at
        AND ROW(p."tradingViewDispatchConsumptionId", p."marketPolicyDispatchConsumptionId", p."marketPolicyDispatchDecisionId",
            p."executionObligationId", p."workerClaimId", p."entryExposureClaimId", p."tradingAccountId", p."securityId",
            p."executionAuthorizationId", p."clientOrderId", p."effectiveDeadlineAt")
          IS NOT DISTINCT FROM ROW(tv.id, mi.id, d.id, o.id, w.id, c.id, i."tradingAccountId", c."securityId",
            a.id, i."clientOrderId", deadline.at))) AS "permissionValid",
      (r.id IS NULL OR (ROW(r."permissionId", r."tradingViewDispatchConsumptionId", r."marketPolicyDispatchConsumptionId")
        IS NOT DISTINCT FROM ROW(p.id, tv.id, mi.id)
        AND (r.outcome <> 'CONSUMED' OR COALESCE(p.id IS NOT NULL AND r."resolvedAt" < deadline.at
          AND r."preResolutionFenceVersion" = p."prePermissionFenceVersion" + 1, false)))) AS "resolutionValid",
      (EXISTS (SELECT 1 FROM external_signal_marked_intent_broker_evidence(i.id))
        -- A malformed direct reference across accounts is a contradiction, never attributable delivery.
        OR EXISTS (SELECT 1 FROM "BrokerOrder" b WHERE b."orderIntentId" = i.id)
        OR EXISTS (SELECT 1 FROM "BrokerActivity" b WHERE b."orderIntentId" = i.id)
        OR EXISTS (SELECT 1 FROM "MarketPolicyBrokerUnenforcedDispatch" u WHERE u."orderIntentId" = i.id))
        AS "unexpectedBrokerEvidence",
      events.adapter_count AS "adapterCount", events.adapter_matches AS "adapterMatches",
      (events.outcome_present OR EXISTS (SELECT 1 FROM "OrderIntentBrokerOpportunityEvent" e
        WHERE e."orderIntentId" = i.id AND e."eventType" NOT IN ('OPPORTUNITY_CAPTURED','DEFERRED','MISSING_OBSERVATION')))
        AS "otherDeliveryEvidence",
      events.not_sent_count AS "notSentCount", events.release_count AS "releaseCount",
      (events.not_sent_count = 1 AND events.release_count = 1 AND events.not_sent_id < events.release_id)
        AS "withdrawalEventsMatch",
      (c."releasedAt" IS NOT NULL OR c.status = 'RELEASED') AS released,
      i."blockReason",
      (p.id IS NOT NULL OR events.worker_count <> CASE WHEN w.id IS NULL THEN 0 ELSE 1 END
        OR i."trackedPositionId" IS NOT NULL OR c."trackedPositionId" IS NOT NULL OR ac."trackedPositionId" IS NOT NULL
        OR (w.id IS NOT NULL AND i.status NOT IN ('submitting', 'blocked'))
        OR (i.status = 'submitting' AND (c.status <> 'ENTRY_SUBMITTING' OR c."releasedAt" IS NOT NULL))
        OR (i.status = 'blocked' AND refusal.producer IS NOT NULL AND events.not_sent_count = 0)
        OR (i.status = 'failed' AND i."blockReason" = ${STALE_ADMISSION_BLOCK} AND events.not_sent_count = 0)
        OR (i.status = 'blocked' AND i."blockReason" LIKE 'Trading account deactivated: %'
          AND c."releasedAt" IS NULL)
        OR EXISTS (SELECT 1 FROM "EntryExposureClaimEvent" marker
          WHERE marker."externalSignalOrderIntentId" = i.id)) AS "prePairConflict",
      (c2.blocked_with_evidence AND events.release_count = 0
        AND c.status = CASE WHEN w.id IS NULL THEN 'ENTRY_PENDING' ELSE 'ENTRY_SUBMITTING' END
        AND c."releasedAt" IS NULL AND c."releaseReason" IS NULL) AS "prePairReleasePending",
      (c2.blocked_with_evidence AND c.status = 'RELEASED'
        AND c."releasedAt" IS NOT NULL AND c."releaseReason" = i."blockReason"
        AND events.release_count = 1 AND events.c2_not_sent_id < events.c2_release_id) AS "prePairTerminal",
      CASE WHEN c.status = 'RELEASED' AND c."releasedAt" IS NOT NULL AND events.release_count = 1
        AND recovery.no_conflict
        THEN CASE
          WHEN c2.blocked_with_evidence AND events.c2_not_sent_id < events.sweep_release_id
            AND c."releaseReason" = ${SWEEP_RELEASE} THEN 'C2_TERMINAL_SWEEP_RELEASE'
          WHEN stale.failed_with_evidence AND events.stale_not_sent_id < events.stale_release_id
            AND c."releaseReason" = ${STALE_RELEASE} THEN 'STALE_ADMISSION_RECOVERY_RELEASE'
          WHEN stale.failed_with_evidence AND events.stale_not_sent_id < events.sweep_release_id
            AND c."releaseReason" = ${SWEEP_RELEASE} THEN 'STALE_ADMISSION_TERMINAL_SWEEP_RELEASE'
          WHEN i.status = 'blocked' AND i."blockReason" LIKE 'Trading account deactivated: %'
            AND w.id IS NULL AND events.not_sent_count = 0 AND events.deactivation_release_id IS NOT NULL
            AND c."releaseReason" = ${DEACTIVATION_RELEASE} THEN 'ACCOUNT_DEACTIVATION_RELEASE'
        END
      END AS "recoveryRelease",
      (stale.failed_with_evidence AND events.release_count = 0 AND recovery.no_conflict
        AND c.status = 'ENTRY_PENDING' AND c."releasedAt" IS NULL AND c."releaseReason" IS NULL)
        AS "staleReleasePending",
      (i.status = 'submitting' AND c.status = 'ENTRY_SUBMITTING' AND c."releasedAt" IS NULL
        AND i."trackedPositionId" IS NULL AND c."trackedPositionId" IS NULL AND ac."trackedPositionId" IS NULL
        AND (ac.status = 'ENTRY_INTENT_CREATED' OR (ac.status = 'EXIT_PENDING' AND cycle_exit.accepted)))
        AS "unarmedLifecycle",
      (i.status = 'submitting' AND c.status IN ('ENTRY_SUBMITTING', 'UNRESOLVED') AND c."releasedAt" IS NULL
        AND i."trackedPositionId" IS NULL AND c."trackedPositionId" IS NULL AND ac."trackedPositionId" IS NULL
        AND (ac.status = 'ENTRY_INTENT_CREATED' OR (ac.status = 'EXIT_PENDING' AND cycle_exit.accepted)))
        AS "armedLifecycle",
      (i.status = 'blocked' AND i."blockReason" = ${WITHDRAWAL} AND c.status = 'RELEASED'
        AND c."releasedAt" IS NOT NULL AND c."releaseReason" = ${WITHDRAWAL}
        AND i."trackedPositionId" IS NULL AND c."trackedPositionId" IS NULL AND ac."trackedPositionId" IS NULL) AS "withdrawnLifecycle"
    FROM "OrderIntent" i
    JOIN "TradingAccount" ta ON ta.id = i."tradingAccountId" AND ta.environment = 'PAPER'
    LEFT JOIN "ExternalSignalTradeCycleAccount" ac ON ac.id = i."externalSignalAccountCycleId"
    LEFT JOIN "ExternalSignalTradeCycle" sc ON sc.id = ac."externalSignalTradeCycleId"
    LEFT JOIN "ExternalSignalEntryExecutionObligation" o ON o."orderIntentId" = i.id
    LEFT JOIN "Signal" s ON s.id = o."entrySignalId"
    LEFT JOIN "SignalRoute" route ON route.id = o."entrySignalRouteId"
    LEFT JOIN "SignalRoutingRun" routing ON routing.id = route."signalRoutingRunId"
    LEFT JOIN "ExternalSignalEntryExecutionAuthorization" a ON a.id = o."authorizationId"
    LEFT JOIN "EntryExposureClaim" c ON c."orderIntentId" = i.id
    LEFT JOIN "OrderIntentMarketPolicyEnforcementObligation" mio ON mio."orderIntentId" = i.id
    LEFT JOIN "ExternalSignalBrokerWorkerClaim" w ON w."orderIntentId" = i.id
    LEFT JOIN "ExternalSignalBrokerDispatchConsumption" tv ON tv."orderIntentId" = i.id
    LEFT JOIN "MarketPolicyBrokerDispatchConsumption" mi ON mi."orderIntentId" = i.id
    LEFT JOIN "MarketPolicyBrokerDispatchDecision" d ON d.id = mi."decisionId"
    LEFT JOIN "ExternalSignalBrokerSendPermission" p ON p."orderIntentId" = i.id
    LEFT JOIN "ExternalSignalBrokerSendResolution" r ON r."orderIntentId" = i.id
    CROSS JOIN LATERAL (SELECT COALESCE(c.id IS NOT NULL
      AND c."tradingAccountId" = i."tradingAccountId"
      AND ac."tradingAccountId" = i."tradingAccountId"
      AND ac."entryOrderIntentId" = i.id AND c."securityId" = ac."securityId", false) AS valid) diagnostic_claim
    CROSS JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'eventId', e.id, 'createdAt', to_char(e."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'attributable', COALESCE(diagnostic_claim.valid
          AND e."evidenceJson" = jsonb_build_object(
            'orderIntentId', i.id, 'clientOrderId', i."clientOrderId",
            'intentStatus', e."evidenceJson"->'intentStatus',
            'reconciliationRequired', true, 'executionAuthority', 'NONE')
          AND e."evidenceJson"->>'intentStatus' IN (${Prisma.join(SUBMITTED_ORDER_SYNC_INTENT_STATUSES)})
          AND e."externalSignalOrderIntentId" IS NULL
          AND e."externalSignalTradingAccountId" IS NULL
          AND e."externalSignalClientOrderId" IS NULL
          AND e."externalSignalBrokerProtocol" IS NULL
          AND e."externalSignalBrokerSendPermissionId" IS NULL
          AND e."externalSignalBrokerSendResolutionId" IS NULL
          AND e."preAdapterFenceVersion" IS NULL, false)
      ) ORDER BY e.id), '[]'::jsonb) AS candidates
      FROM "EntryExposureClaimEvent" e
      WHERE e."claimId" = c.id AND c."tradingAccountId" = i."tradingAccountId"
        AND e."eventType" = ${MISSING_LOCAL_BROKER_ORDER}
    ) diagnostics
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM "Signal" x
      WHERE x."externalSignalTradeCycleId" = o."sourceCycleId" AND x.event = 'EXIT_LONG') AS accepted) cycle_exit
    CROSS JOIN LATERAL (SELECT CASE WHEN tv.id IS NOT NULL AND d."dispatchExpiresAt" IS NOT NULL
      THEN least(tv."authorizationDeadlineAt", d."dispatchExpiresAt") END AS at) deadline
    -- The worker commits the block and not-sent event together. The shared exposure
    -- release commits later. Risk refusals use the recorded risk reason as their block reason.
    CROSS JOIN LATERAL (SELECT CASE
      WHEN i."blockReason" IN ('TRADINGVIEW_C2_PRECLAIM_READINESS_REFUSED',
        'TRADINGVIEW_ENTRY_SIGNAL_EXPIRED', 'TRADINGVIEW_C2_CLAIM_AUTHORITY_REFUSED')
        THEN CASE WHEN w.id IS NULL THEN 'TRADINGVIEW_C2_PRECLAIM_REFUSAL' END
      WHEN w.id IS NOT NULL THEN CASE i."blockReason"
        WHEN 'TRADINGVIEW_C2_BROKER_DISPATCH_UNAVAILABLE' THEN 'TRADINGVIEW_C2_DISPATCH_UNAVAILABLE'
        WHEN 'TRADINGVIEW_C2_POST_CLAIM_FAILURE' THEN 'WORKER_PRE_BOUNDARY_FAILURE'
        WHEN 'TRADINGVIEW_C2_STALE_PRE_DISPATCH_CLAIM' THEN 'TRADINGVIEW_C2_PRE_DISPATCH_RECOVERY'
        ELSE CASE WHEN i."blockReason" <> ''
          AND i."rawRequestJson"#>'{riskEvaluation,allowed}' = 'false'::jsonb
          AND i."rawRequestJson"#>>'{riskEvaluation,reason}' = i."blockReason"
          THEN 'TRADINGVIEW_C2_RISK_REFUSAL' END
      END
    END AS producer) refusal
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE e."eventType" = ${ADAPTER_INVOCATION_STARTED_EVENT})::int AS adapter_count,
        COALESCE(bool_or(e."eventType" = ${ADAPTER_INVOCATION_STARTED_EVENT}
          AND e."externalSignalBrokerProtocol" = ${ADAPTER_PROTOCOL}
          AND e."evidenceJson"->>'protocol' = ${ADAPTER_PROTOCOL}
          AND ROW(e."externalSignalBrokerSendResolutionId", e."externalSignalBrokerSendPermissionId",
            e."externalSignalOrderIntentId", e."externalSignalTradingAccountId", e."externalSignalClientOrderId", e."preAdapterFenceVersion")
          IS NOT DISTINCT FROM ROW(r.id, p.id, i.id, i."tradingAccountId", i."clientOrderId", r."preResolutionFenceVersion")), false) AS adapter_matches,
        COALESCE(bool_or(e."eventType" IN (${Prisma.join(DISPATCH_OUTCOME_EVENT_TYPES)})), false) AS outcome_present,
        COALESCE(bool_or(e."eventType" = ${WORKER_CLAIMED_EVENT}), false) AS worker_present,
        count(*) FILTER (WHERE e."eventType" = ${WORKER_CLAIMED_EVENT})::int AS worker_count,
        min(e.id) FILTER (WHERE e."eventType" = ${WORKER_CLAIMED_EVENT}) AS worker_event_id,
        COALESCE(bool_or(e."eventType" = ${WORKER_CLAIMED_EVENT}
          AND e."evidenceJson"->'workerClaimId' = to_jsonb(w.id)), false) AS worker_matches,
        count(*) FILTER (WHERE e."eventType" = ${NOT_SENT_EVIDENCE_EVENT})::int AS not_sent_count,
        count(*) FILTER (WHERE e."eventType" = ${RELEASE_EVENT})::int AS release_count,
        COALESCE(bool_or((e."eventType" LIKE 'RELEASED%' AND e."eventType" <> ${RELEASE_EVENT})
          OR e."eventType" IN ('POSITION_ATTACHED', 'POSITION_ATTACHMENT_CONFLICT',
            'OBSERVED_UNATTRIBUTED_BROKER_POSITION', 'UNSUBMITTED_RELEASE_REFUSED',
            'BROKER_ORDER_ACCEPTED', 'BROKER_ORDER_RECOVERED', 'BROKER_ORDER_STATUS_OBSERVED',
            'BROKER_ORDER_FILLED_AWAITING_POSITION', 'RECOVERY_LINKED_LOCAL_BROKER_ORDER',
            'RECOVERY_FOUND_BROKER_ORDER', 'FULL_FILL_IMPORTED_AWAITING_POSITION', 'FULL_FILL_LINKED_TO_POSITION')),
          false) AS other_lifecycle,
        min(e.id) FILTER (WHERE e."eventType" = ${NOT_SENT_EVIDENCE_EVENT}
          AND e."evidenceJson"->>'producer' = refusal.producer
          AND e."evidenceJson"->>'source' = 'WORKER'
          AND e."evidenceJson"->>'reason' = i."blockReason"
          AND e."evidenceJson"->'orderIntentId' = to_jsonb(i.id)
          AND e."evidenceJson"->>'classification' = 'NOT_SENT_PRE_DISPATCH'
          AND e."evidenceJson"->'networkRequestIssued' = 'false'::jsonb
          AND e."evidenceJson"->>'adapterInvocation' = 'NOT_INVOKED'
          AND e."evidenceJson"->'workerClaimId' IS NOT DISTINCT FROM to_jsonb(w.id)) AS c2_not_sent_id,
        min(e.id) FILTER (WHERE e."eventType" = ${NOT_SENT_EVIDENCE_EVENT}
          AND e."evidenceJson"->'orderIntentId' = to_jsonb(i.id)
          AND NOT (e."evidenceJson" ? 'workerClaimId')
          AND e."evidenceJson" @> '{
            "producer":"STALE_ADMISSION_NEVER_EXECUTABLE","source":"STALE_ADMISSION_RECOVERY",
            "classification":"NOT_SENT_PRE_DISPATCH","adapterInvocation":"NOT_INVOKED",
            "networkRequestIssued":false,"executionAuthority":"NONE",
            "proof":{"basis":"CLAIM_NEVER_LEFT_ENTRY_PENDING","intentStatus":"received","thresholdMs":900000,
              "consumptionId":null,"dispatchDecisionId":null,"dispatchDecisionOutcome":null,
              "unenforcedDispatchId":null,"unenforcedDispatchBasis":null,"liveArmingTerminationId":null,
              "dispatchOpportunityEvents":0,"brokerOrders":0,"brokerActivities":0}
          }'::jsonb AND e."evidenceJson"->>'reason' = ${STALE_RELEASE}) AS stale_not_sent_id,
        min(e.id) FILTER (WHERE e."eventType" = ${RELEASE_EVENT}
          AND e."evidenceJson"->>'reason' = i."blockReason"
          AND e."evidenceJson"->>'notSentBasis' = CASE WHEN w.id IS NULL
            THEN 'CLAIM_NEVER_REACHED_BROKER_BOUNDARY' ELSE 'RECORDED_NOT_SENT_EVIDENCE' END) AS c2_release_id,
        min(e.id) FILTER (WHERE e."eventType" = ${RELEASE_EVENT}
          AND e."evidenceJson" = jsonb_build_object('reason', ${SWEEP_RELEASE}::text, 'notSentBasis',
            CASE WHEN w.id IS NULL THEN 'CLAIM_NEVER_REACHED_BROKER_BOUNDARY' ELSE 'RECORDED_NOT_SENT_EVIDENCE' END))
          AS sweep_release_id,
        min(e.id) FILTER (WHERE e."eventType" = ${RELEASE_EVENT}
          AND e."evidenceJson" = jsonb_build_object('reason', ${STALE_RELEASE}::text,
            'notSentBasis', 'CLAIM_NEVER_REACHED_BROKER_BOUNDARY')) AS stale_release_id,
        min(e.id) FILTER (WHERE e."eventType" = ${RELEASE_EVENT}
          AND e."evidenceJson" = jsonb_build_object('reason', ${DEACTIVATION_RELEASE}::text,
            'notSentBasis', 'CLAIM_NEVER_REACHED_BROKER_BOUNDARY')) AS deactivation_release_id,
        min(e.id) FILTER (WHERE e."eventType" = ${NOT_SENT_EVIDENCE_EVENT}
          AND e."evidenceJson"->>'producer' = ${WITHDRAWAL}
          AND e."evidenceJson"->'workerClaimId' = to_jsonb(w.id)
          AND e."evidenceJson"->'withdrawalResolutionId' = to_jsonb(r.id)) AS not_sent_id,
        min(e.id) FILTER (WHERE e."eventType" = ${RELEASE_EVENT}
          AND e."evidenceJson"->>'producer' = ${WITHDRAWAL}
          AND e."evidenceJson"->'withdrawalResolutionId' = to_jsonb(r.id)) AS release_id
      FROM "EntryExposureClaimEvent" e WHERE e."claimId" = c.id
    ) events
    CROSS JOIN LATERAL (SELECT (i.status = 'blocked' AND events.not_sent_count = 1
      AND events.c2_not_sent_id IS NOT NULL
      AND (w.id IS NULL OR events.worker_event_id < events.c2_not_sent_id)) AS blocked_with_evidence) c2
    CROSS JOIN LATERAL (SELECT (i.status = 'failed'
      AND i."blockReason" = ${STALE_ADMISSION_BLOCK}
      AND w.id IS NULL AND events.not_sent_count = 1 AND events.stale_not_sent_id IS NOT NULL)
      AS failed_with_evidence) stale
    -- These paths cannot have progressed into exposure-bearing lifecycle states.
    CROSS JOIN LATERAL (SELECT NOT events.other_lifecycle
      AND NOT EXISTS (SELECT 1 FROM "LiveEntryArmingTermination" l
        WHERE l."orderIntentId" = i.id AND l.type = 'CONSUMED') AS no_conflict) recovery
    WHERE i.id = ${orderIntentId} AND i."tradingAccountId" = ${tradingAccountId}
      AND i."externalSignalAccountCycleId" IS NOT NULL
  `;
}

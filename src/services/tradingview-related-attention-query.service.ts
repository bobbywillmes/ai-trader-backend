import { Prisma, type OperationalAttention } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { tradingViewDeliveryAttentionKey } from './external-signal-delivery-attention.service.js';
import { OPERATIONAL_ATTENTION_CODES as codes, OPERATIONAL_ATTENTION_SOURCES as sources } from './operational-attention.service.js';

type MatchBasis = 'TRADINGVIEW_DELIVERY_INTENT' | 'RECONCILIATION_INTENT' |
  'RECONCILIATION_BROKER_ORDER' | 'RECONCILIATION_EXPOSURE_CLAIM';

type Episode = Pick<OperationalAttention, 'id' | 'code' | 'source' | 'status' |
  'severity' | 'revision' | 'lastObservedAt'> & { matchBasis: MatchBasis };

export async function listRelatedTradingViewAttention(
  tradingAccountId: number,
  orderIntentId: number,
  pageSize: number,
  beforeId: number | null,
) {
  const rows = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '2500ms'`;
    return tx.$queryRaw<({ observedAt: Date } & (Episode | { id: null }))[]>`
      SELECT statement_timestamp() AS "observedAt", episode.*
      FROM "OrderIntent" i
      JOIN "TradingAccount" ta ON ta.id = i."tradingAccountId" AND ta.environment = 'PAPER'
      JOIN "ExternalSignalTradeCycleAccount" ac ON ac.id = i."externalSignalAccountCycleId"
        AND ac."entryOrderIntentId" = i.id AND ac."tradingAccountId" = i."tradingAccountId"
        AND ac."tradingAccountSubscriptionId" = i."tradingAccountSubscriptionId"
        AND ac."subscriptionId" = i."subscriptionId"
      JOIN "ExternalSignalTradeCycle" sc ON sc.id = ac."externalSignalTradeCycleId"
        AND sc."securityId" = ac."securityId"
      LEFT JOIN "EntryExposureClaim" c ON c."orderIntentId" = i.id
      LEFT JOIN "ExternalSignalEntryExecutionObligation" o ON o."orderIntentId" = i.id
      LEFT JOIN LATERAL (
        SELECT a.id, a.code, a.source, a.status, a.severity, a.revision, a."lastObservedAt",
          basis.value AS "matchBasis"
        FROM "OperationalAttention" a
        LEFT JOIN "BrokerOrder" b ON b.id = a."brokerOrderId"
          AND b."orderIntentId" = i.id AND b."tradingAccountId" = i."tradingAccountId"
          AND b."securityId" = ac."securityId" AND b.side = 'buy'
          AND b."clientOrderId" = i."clientOrderId"
        CROSS JOIN LATERAL (SELECT CASE
          WHEN a.source = ${sources.WORKER} AND a.code = ${codes.TRADINGVIEW_C2_WORKER_RECOVERY_REQUIRED}
            AND a.fingerprint = ${tradingViewDeliveryAttentionKey(orderIntentId)}
            AND a."orderIntentId" = i.id AND a."brokerOrderId" IS NULL AND c.id IS NOT NULL
            AND a."detailsJson"->'claimId' = to_jsonb(c.id)
            AND a."detailsJson"->'orderIntentId' = to_jsonb(i.id)
            THEN 'TRADINGVIEW_DELIVERY_INTENT'
          WHEN a.source = ${sources.RECONCILIATION} AND a.code = ${codes.LIFECYCLE_REVIEW_REQUIRED}
            AND a."orderIntentId" = i.id AND a."brokerOrderId" IS NULL
            AND a."detailsJson"->>'findingCode' = 'entry_exposure_claim_missing'
            AND a.fingerprint = concat('account:', ta.id, '|reconciliation:entry_exposure_claim_missing|orderIntent:', i.id)
            THEN 'RECONCILIATION_INTENT'
          WHEN a.source = ${sources.RECONCILIATION} AND a.code = ${codes.LIFECYCLE_REVIEW_REQUIRED}
            AND a."orderIntentId" = i.id AND a."brokerOrderId" IS NULL AND c.id IS NOT NULL
            AND a."detailsJson"->>'findingCode' = 'entry_exposure_claim_unresolved'
            AND a."detailsJson"->'orderIntentId' = to_jsonb(i.id)
            AND a.fingerprint = concat('account:', ta.id, '|reconciliation:entry_exposure_claim_unresolved|entryExposureClaim:', c.id)
            THEN 'RECONCILIATION_EXPOSURE_CLAIM'
          WHEN a.source = ${sources.RECONCILIATION} AND b.id IS NOT NULL AND (
            (a.code = ${codes.HISTORICAL_ENTRY_LIFECYCLE_INCOMPLETE}
              AND a."detailsJson"->>'findingCode' IN (
                'local_order_status_stale_terminal_broker_order', 'historical_filled_entry_position_link_missing')
              AND a."detailsJson"->'brokerOrderRecordId' = to_jsonb(b.id)
              AND a.fingerprint = concat('account:', ta.id, '|historical-entry-lifecycle:brokerOrder:', b.id))
            OR (a.code = ${codes.LIFECYCLE_REVIEW_REQUIRED}
              AND a."detailsJson"->>'findingCode' = 'entry_exposure_claim_missing'
              AND a.fingerprint = concat('account:', ta.id, '|reconciliation:entry_exposure_claim_missing|brokerOrder:', b.id))
          ) THEN 'RECONCILIATION_BROKER_ORDER'
        END AS value) basis
        WHERE a."tradingAccountId" = ta.id
          AND (a."orderIntentId" = i.id OR b.id IS NOT NULL)
          AND a."trackedPositionId" IS NULL
          AND (a."orderIntentId" IS NULL OR a."orderIntentId" = i.id)
          AND (NOT (a."detailsJson" ? 'orderIntentId') OR a."detailsJson"->'orderIntentId' = to_jsonb(i.id))
          -- Producer JSON can corroborate an independently joined identity or veto a conflict.
          AND (NOT (a."detailsJson" ? 'tradingAccountId') OR a."detailsJson"->'tradingAccountId' = to_jsonb(ta.id))
          AND (NOT (a."detailsJson" ? 'accountCycleId') OR a."detailsJson"->'accountCycleId' = to_jsonb(ac.id))
          AND (NOT (a."detailsJson" ? 'sourceCycleId') OR a."detailsJson"->'sourceCycleId' = to_jsonb(sc.id))
          AND (NOT (a."detailsJson" ? 'claimId') OR a."detailsJson"->'claimId' = to_jsonb(c.id))
          AND (NOT (a."detailsJson" ? 'workerClaimId') OR EXISTS (
            SELECT 1 FROM "ExternalSignalBrokerWorkerClaim" detail_worker
            WHERE detail_worker."orderIntentId" = i.id
              AND a."detailsJson"->'workerClaimId' = to_jsonb(detail_worker.id)
          ))
          AND basis.value IS NOT NULL
          AND (${beforeId}::integer IS NULL OR a.id < ${beforeId}::integer)
        ORDER BY a.id DESC
        LIMIT ${pageSize + 1}
      ) episode ON true
      WHERE i.id = ${orderIntentId} AND i."tradingAccountId" = ${tradingAccountId}
        AND i.side = 'buy' AND i.source = 'tradingview'
        AND (c.id IS NULL OR (c."tradingAccountId" = ta.id AND c."securityId" = ac."securityId"))
        AND (o.id IS NULL OR (o."accountCycleId" = ac.id AND o."sourceCycleId" = sc.id
          AND o."entrySignalRouteId" = ac."entrySignalRouteId"
          AND o."rolloutGenerationId" = ac."entryRolloutGenerationId"
          AND o."clientOrderId" = i."clientOrderId"))
        AND NOT EXISTS (
          SELECT 1 FROM "ExternalSignalBrokerWorkerClaim" w
          WHERE (w."orderIntentId" = i.id OR w."accountCycleId" = ac.id OR w."executionObligationId" = o.id)
            AND NOT COALESCE(w."orderIntentId" = i.id AND w."accountCycleId" = ac.id
              AND w."executionObligationId" = o.id
              AND w."rolloutGenerationId" = ac."entryRolloutGenerationId"
              AND w."clientOrderId" = i."clientOrderId", false)
        )
      ORDER BY episode.id DESC
    `;
  }, { maxWait: 1500, timeout: 4000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

  const first = rows[0];
  if (!first) return null;
  const episodes: Episode[] = [];
  for (const row of rows.slice(0, pageSize)) {
    if (row.id === null) continue;
    const { observedAt: _observedAt, ...episode } = row;
    episodes.push(episode);
  }
  return {
    tradingAccountId,
    orderIntentId,
    observedAt: first.observedAt,
    authority: 'OBSERVATION_ONLY' as const,
    associationScope: 'VERIFIED_PRODUCERS_ONLY' as const,
    episodes,
    pagination: { pageSize, nextBeforeId: rows.length > pageSize ? episodes.at(-1)!.id : null },
  };
}
